//! Reads one AnomaPay action from stdin as JSON, writes the protocol adapter transaction to stdout as JSON.
//!
//! `check` runs the constraints of the compliance and transfer circuits natively and leaves the proof empty.
//! `prove` makes the RISC Zero proofs, aggregates them and wraps them into one Groth16 proof (cargo feature `prove`).

use std::io::Read;

use anoma_rm_risc0::action_tree::ActionTree;
use anoma_rm_risc0::compliance::{self, ComplianceWitness};
use anoma_rm_risc0::constants::COMPLIANCE_VK;
use anoma_rm_risc0::kind_tree::KindTree;
use anoma_rm_risc0::logic_instance::ExpirableBlob;
use anoma_rm_risc0::merkle_path::MerklePath;
use anoma_rm_risc0::nullifier_key::{NullifierKey, NullifierKeyCommitment};
use anoma_rm_risc0::resource::{Resource, ResourceWitness, ResourceWitnessConsumed};
use anoma_rm_risc0::resource_logic::LogicCircuit;
use anoma_rm_risc0::utils::words_to_bytes;
use anoma_rm_risc0::{ActionAggregated, AggregationInstance, AggregationResourceInstance, Digest};
use anoma_rm_risc0_gadgets::authority::{AuthoritySigningKey, AuthorityVerifyingKey};
use anomapay_erc20_witness::call_type::CallType;
use anomapay_erc20_witness::{
    AUTH_SIGNATURE_DOMAIN, EncryptionInfo, ForwarderInfo, LabelInfo, PermitInfo, TokenTransferWitness, ValueInfo,
};
use anyhow::{Context, Result, anyhow, ensure};
use k256::AffinePoint;
use serde::Deserialize;
use serde_json::{Value, json};

/// The image id of AnomaPay's token circuit in anomapay_erc20_library 2.1.0. `prove` compares it with the library.
const TRANSFER_CIRCUIT: &str = "bcab4a348e091a47923a602d09d79077ff8a31f227355c9acdf628b6900db9f3";

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Job {
    forwarder: String,
    token: String,
    resources: Vec<Entry>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Note {
    logic_ref: String,
    label_ref: String,
    /// Decimal.
    quantity: String,
    value_ref: String,
    is_ephemeral: bool,
    nonce: String,
    nk_commitment: String,
    rand_seed: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Entry {
    note: Note,
    role: Role,
}

#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase", rename_all_fields = "camelCase")]
enum Role {
    /// Consumed: pulls tokens from an account with its Permit2 signature.
    Deposit { nullifier_key: String, account: String, permit_nonce: String, permit_deadline: String, permit_signature: String },
    /// Consumed: spends a note its owner holds.
    Spend { nullifier_key: String, authority_secret: String, encryption_key: String, leaf_index: u64, siblings: Vec<String> },
    /// Created: a note for the holder of a Pay Address.
    Pay { authority_key: String, discovery_key: String, encryption_key: String },
    /// Created: releases tokens to an account.
    Withdraw { account: String },
}

fn bytes(text: &str) -> Result<Vec<u8>> {
    hex::decode(text.trim_start_matches("0x")).with_context(|| format!("not hex: {text}"))
}
fn array(text: &str) -> Result<[u8; 32]> {
    bytes(text)?.try_into().map_err(|_| anyhow!("expected 32 bytes: {text}"))
}
fn digest(text: &str) -> Result<Digest> {
    Ok(Digest::from(array(text)?))
}
fn point(text: &str) -> Result<AffinePoint> {
    let key = k256::PublicKey::from_sec1_bytes(&bytes(text)?).map_err(|e| anyhow!("bad public key: {e}"))?;
    Ok(*key.as_affine())
}

impl Note {
    fn resource(&self) -> Result<Resource> {
        Ok(Resource {
            logic_ref: digest(&self.logic_ref)?,
            label_ref: digest(&self.label_ref)?,
            quantity: self.quantity.parse()?,
            value_ref: digest(&self.value_ref)?,
            is_ephemeral: self.is_ephemeral,
            nonce: array(&self.nonce)?,
            nk_commitment: NullifierKeyCommitment::from_bytes(&bytes(&self.nk_commitment)?)
                .map_err(|e| anyhow!("{e:?}"))?,
            rand_seed: array(&self.rand_seed)?,
        })
    }
}

/// The compliance witness and one transfer witness per resource, in the order of the job.
fn witnesses(job: &Job) -> Result<(ComplianceWitness, Vec<TokenTransferWitness>, Digest)> {
    let resources = job.resources.iter().map(|e| e.note.resource()).collect::<Result<Vec<_>>>()?;
    let mut compliance = Vec::new();
    for (entry, resource) in job.resources.iter().zip(&resources) {
        compliance.push(match &entry.role {
            Role::Deposit { nullifier_key, .. } => ResourceWitness::Consumed(ResourceWitnessConsumed::from_resource(
                *resource,
                NullifierKey::from_bytes(array(nullifier_key)?),
            )),
            Role::Spend { nullifier_key, leaf_index, siblings, .. } => {
                let path = siblings
                    .iter()
                    .enumerate()
                    .map(|(level, sibling)| Ok((digest(sibling)?, (leaf_index >> level) & 1 == 1)))
                    .collect::<Result<Vec<_>>>()?;
                ResourceWitness::Consumed(ResourceWitnessConsumed::from_resource_with_path(
                    *resource,
                    NullifierKey::from_bytes(array(nullifier_key)?),
                    MerklePath::from_path(&path),
                ))
            }
            Role::Pay { .. } | Role::Withdraw { .. } => ResourceWitness::Created(*resource),
        });
    }
    let tags = compliance
        .iter()
        .map(|w| match w {
            ResourceWitness::Consumed(w) => w.resource.nullifier(&w.nf_key).map_err(|e| anyhow!("nullifier: {e}")),
            ResourceWitness::Created(resource) => Ok(resource.commitment()),
        })
        .collect::<Result<Vec<_>>>()?;
    let root = ActionTree::new(tags).root().map_err(|e| anyhow!("action tree: {e:?}"))?;

    let forwarder = bytes(&job.forwarder)?;
    let token = bytes(&job.token)?;
    let label = || LabelInfo { forwarder_addr: forwarder.clone(), erc20_token_addr: token.clone() };
    let mut logics = Vec::new();
    for (entry, resource) in job.resources.iter().zip(resources) {
        let mut w = TokenTransferWitness { resource, action_tree_root: root, ..Default::default() };
        match &entry.role {
            Role::Deposit { nullifier_key, account, permit_nonce, permit_deadline, permit_signature } => {
                w.is_consumed = true;
                w.nf_key = Some(NullifierKey::from_bytes(array(nullifier_key)?));
                w.label_info = Some(label());
                w.forwarder_info = Some(ForwarderInfo {
                    call_type: CallType::Wrap,
                    ethereum_account_addr: bytes(account)?,
                    permit_info: Some(PermitInfo {
                        permit_nonce: bytes(permit_nonce)?,
                        permit_deadline: bytes(permit_deadline)?,
                        permit_sig: bytes(permit_signature)?,
                    }),
                });
            }
            Role::Spend { nullifier_key, authority_secret, encryption_key, .. } => {
                let key = AuthoritySigningKey::from_bytes(&array(authority_secret)?).map_err(|e| anyhow!("{e:?}"))?;
                w.is_consumed = true;
                w.nf_key = Some(NullifierKey::from_bytes(array(nullifier_key)?));
                w.auth_sig = Some(key.sign(AUTH_SIGNATURE_DOMAIN, root.as_bytes()));
                w.value_info = Some(ValueInfo {
                    auth_pk: AuthorityVerifyingKey::from_signing_key(&key),
                    encryption_pk: point(encryption_key)?,
                });
            }
            Role::Pay { authority_key, discovery_key, encryption_key } => {
                w.encryption_info = Some(EncryptionInfo::new(&point(discovery_key)?));
                w.label_info = Some(label());
                w.value_info = Some(ValueInfo {
                    auth_pk: AuthorityVerifyingKey::from_affine(point(authority_key)?),
                    encryption_pk: point(encryption_key)?,
                });
            }
            Role::Withdraw { account } => {
                w.label_info = Some(label());
                w.forwarder_info = Some(ForwarderInfo {
                    call_type: CallType::Unwrap,
                    ethereum_account_addr: bytes(account)?,
                    permit_info: None,
                });
            }
        }
        logics.push(w);
    }
    Ok((compliance::from_resources(compliance, &KindTree::empty()), logics, root))
}

/// Runs every constraint of the circuits without a proof.
fn check(compliance: &ComplianceWitness, logics: &[TokenTransferWitness], root: Digest) -> Result<AggregationInstance> {
    let unit = compliance::constrain(compliance).map_err(|e| anyhow!("compliance circuit: {e:?}"))?;
    ensure!(unit.resource_instances.len() == logics.len(), "one transfer witness per resource");
    let mut resources = Vec::new();
    for (position, (instance, logic)) in unit.resource_instances.iter().zip(logics).enumerate() {
        let out = logic.constrain().map_err(|e| anyhow!("transfer circuit, resource {position}: {e:?}"))?;
        ensure!(out.tag == instance.tag() && out.is_consumed == instance.is_consumed(), "resource {position}: tags differ");
        ensure!(instance.logic_ref() == digest(TRANSFER_CIRCUIT)?, "resource {position}: another logic");
        resources.push(match instance.commitment_tree_root() {
            Some(commitment_tree_root) => AggregationResourceInstance::Consumed {
                nullifier: instance.tag(),
                logic_ref: instance.logic_ref(),
                commitment_tree_root,
                app_data: out.app_data,
            },
            None => AggregationResourceInstance::Created {
                commitment: instance.tag(),
                logic_ref: instance.logic_ref(),
                app_data: out.app_data,
            },
        });
    }
    Ok(AggregationInstance {
        compliance_vk: COMPLIANCE_VK,
        actions: vec![ActionAggregated {
            resource_instances: resources,
            delta_x: unit.delta_x,
            delta_y: unit.delta_y,
            action_tree_root: root,
        }],
        kind_tree_root: unit.kind_tree_root,
    })
}

#[cfg(not(feature = "prove"))]
fn prove(_: &ComplianceWitness, _: &[TokenTransferWitness]) -> Result<(AggregationInstance, Vec<u8>, Vec<u8>)> {
    anyhow::bail!("this build has no prover: build with `--features prove`")
}

#[cfg(feature = "prove")]
fn prove(compliance: &ComplianceWitness, logics: &[TokenTransferWitness]) -> Result<(AggregationInstance, Vec<u8>, Vec<u8>)> {
    use anoma_rm_risc0::action::Action;
    use anoma_rm_risc0::logic_proof::LogicProver;
    use anoma_rm_risc0::proving_system::{JournalEncoding, ProofType, encode_seal};
    use anoma_rm_risc0::transaction::{self, Delta, Transaction};
    use anoma_rm_risc0::{compliance_unit, delta_proof, logic_proof};
    use anomapay_erc20_library::TransferLogic;
    use std::time::Instant;

    ensure!(TransferLogic::verifying_key() == digest(TRANSFER_CIRCUIT)?, "the library has another circuit");
    let start = Instant::now();
    let mut inputs = Vec::new();
    for (position, logic) in logics.iter().enumerate() {
        let proof = TransferLogic { witness: logic.clone() }.prove(ProofType::Succinct).map_err(|e| anyhow!("transfer proof {position}: {e}"))?;
        inputs.push(logic_proof::verifier_to_input(proof).map_err(|e| anyhow!("{e}"))?);
        eprintln!("transfer proof {position} done at {:?}", start.elapsed());
    }
    let unit = compliance_unit::create(compliance, ProofType::Succinct).map_err(|e| anyhow!("compliance proof: {e}"))?;
    let kinds = compliance_unit::get_instance(&unit).map_err(|e| anyhow!("{e}"))?.kind_tree_root;
    eprintln!("compliance proof done at {:?}", start.elapsed());

    let witness = delta_proof::from_bytes_vec(&[compliance.rcv.clone()]).map_err(|e| anyhow!("{e}"))?;
    let action = Action { compliance_unit: unit, logic_verifier_inputs: inputs };
    let mut tx = transaction::generate_delta_proof(Transaction::create(vec![action], Delta::Witness(witness)))
        .map_err(|e| anyhow!("delta proof: {e}"))?;
    transaction::aggregate(&mut tx, ProofType::Groth16, JournalEncoding::Abi).map_err(|e| anyhow!("aggregation: {e}"))?;
    transaction::verify(&tx, kinds, JournalEncoding::Abi).map_err(|e| anyhow!("the finished transaction: {e}"))?;
    eprintln!("Groth16 proof done at {:?}", start.elapsed());

    let Delta::Proof(delta) = &tx.delta_proof else { anyhow::bail!("no delta proof") };
    let delta = delta.to_bytes().to_vec();
    let aggregation = tx.aggregation.context("no aggregation")?;
    let seal = encode_seal(&aggregation.proof).map_err(|e| anyhow!("{e}"))?;
    Ok((aggregation.instance, delta, seal))
}

fn hex0x(data: &[u8]) -> String {
    format!("0x{}", hex::encode(data))
}

fn blobs(list: &[ExpirableBlob]) -> Value {
    list.iter()
        .map(|b| json!({ "deletionCriterion": b.deletion_criterion, "blob": hex0x(words_to_bytes(&b.blob)) }))
        .collect()
}

/// The arguments of `ProtocolAdapter.execute`. Numbers are hex strings.
fn output(instance: &AggregationInstance, delta: &[u8], seal: &[u8]) -> Value {
    let actions: Vec<Value> = instance
        .actions
        .iter()
        .map(|action| {
            let resources: Vec<Value> = action
                .resource_instances
                .iter()
                .map(|r| {
                    let data = r.app_data();
                    json!({
                        "consumed": r.is_consumed(),
                        "tag": hex0x(r.tag().as_bytes()),
                        "logicRef": hex0x(r.logic_ref().as_bytes()),
                        "commitmentTreeRoot": hex0x(r.commitment_tree_root().unwrap_or(Digest::ZERO).as_bytes()),
                        "appData": {
                            "resourcePayload": blobs(&data.resource_payload),
                            "discoveryPayload": blobs(&data.discovery_payload),
                            "externalPayload": blobs(&data.external_payload),
                            "applicationPayload": blobs(&data.application_payload),
                        },
                    })
                })
                .collect();
            json!({
                "resources": resources,
                "unitDelta": { "x": hex0x(words_to_bytes(&action.delta_x)), "y": hex0x(words_to_bytes(&action.delta_y)) },
                "actionTreeRoot": hex0x(action.action_tree_root.as_bytes()),
            })
        })
        .collect();
    json!({
        "actions": actions,
        "deltaProof": hex0x(delta),
        "aggregationProof": hex0x(seal),
        "kindTreeRoot": hex0x(instance.kind_tree_root.as_bytes()),
    })
}

fn main() -> Result<()> {
    let mode = std::env::args().nth(1).unwrap_or_default();
    let mut text = String::new();
    std::io::stdin().read_to_string(&mut text)?;
    let job: Job = serde_json::from_str(&text).context("the job is not valid")?;
    let (compliance, logics, root) = witnesses(&job)?;
    let checked = check(&compliance, &logics, root)?;
    let out = match mode.as_str() {
        "check" => {
            let mut out = output(&checked, &[], &[]);
            // The caller signs the delta itself in this mode.
            out["rcv"] = json!(hex0x(&compliance.rcv));
            out
        }
        "prove" => {
            let (instance, delta, seal) = prove(&compliance, &logics)?;
            output(&instance, &delta, &seal)
        }
        other => anyhow::bail!("unknown mode {other:?}: use `check` or `prove`"),
    };
    println!("{out}");
    Ok(())
}
