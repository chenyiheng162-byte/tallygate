//! Reads one AnomaPay action from stdin as JSON, writes the protocol adapter transaction to stdout as JSON.
//!
//! `check` runs the constraints of the compliance and transfer circuits natively and leaves the proof empty.
//! `prove` makes the RISC Zero proofs, aggregates them and wraps them into one Groth16 proof (cargo feature `prove`).
//! `dry` runs the same guest programs without a proof and says how much there is to prove (cargo feature `prove`). In
//! place of the proof it writes what the proof would state, for contracts/test/RehearsalVerifier.sol.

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
fn prove(_: &ComplianceWitness, _: &[TokenTransferWitness], _: bool) -> Result<(AggregationInstance, Vec<u8>, Vec<u8>)> {
    anyhow::bail!("this build has no prover: build with `--features prove`")
}

/// Runs AnomaPay's guest programs and proves them, one segment at a time, with a line on stderr for every step.
#[cfg(feature = "prove")]
mod guest {
    use anyhow::{Context, Result, bail};
    use risc0_zkvm::{
        ExecutorEnvBuilder, ExecutorImpl, FakeReceipt, ProverOpts, Receipt, Segment, SessionEvents, VerifierContext,
        get_prover_server,
    };
    use std::{cell::Cell, time::Instant};

    /// We estimate 10 GB of memory for a segment of 2^20 cycles; each step down halves that. SEGMENT_PO2 changes it.
    const SEGMENT_PO2: u32 = 19;

    struct Progress {
        segments: usize,
        start: Cell<Instant>,
    }
    impl SessionEvents for Progress {
        fn on_pre_prove_segment(&self, _: &Segment) {
            self.start.set(Instant::now());
        }
        fn on_post_prove_segment(&self, segment: &Segment) {
            eprintln!("  segment {} of {}: {:.0?}", segment.index + 1, self.segments, self.start.get().elapsed());
        }
    }

    /// With `dry` the program runs without a proof, and the receipt is one that no verifier accepts.
    pub fn run(name: &str, env: &mut ExecutorEnvBuilder<'_>, elf: &[u8], dry: bool) -> Result<Receipt> {
        let po2 = std::env::var("SEGMENT_PO2").map_or(Ok(SEGMENT_PO2), |v| v.parse()).context("SEGMENT_PO2")?;
        let mut session = ExecutorImpl::from_elf(env.segment_limit_po2(po2).build()?, elf)?.run()?;
        let segments = session.segments.len();
        eprintln!("{name}: {segments} segments of at most 2^{po2} cycles, {} cycles in all", session.total_cycles);
        if dry {
            let journal = session.journal.clone().unwrap_or_default().bytes;
            return Ok(Receipt::new(FakeReceipt::new(session.claim()?).into(), journal));
        }
        let start = Instant::now();
        session.add_hook(Progress { segments, start: Cell::new(start) });
        let receipt = get_prover_server(&ProverOpts::succinct())?
            .prove_session(&VerifierContext::default(), &session)
            .with_context(|| format!("{name}: the proof failed"))?
            .receipt;
        eprintln!("{name}: proved in {:.0?}", start.elapsed());
        Ok(receipt)
    }

    /// Wraps a proof into Groth16 with the Docker image that risc0-groth16 names. The proof before it took long, so
    /// this step gets a second chance.
    pub fn wrap(receipt: &Receipt) -> Result<Receipt> {
        let opts = ProverOpts::groth16();
        for attempt in 1..=2 {
            let start = Instant::now();
            match get_prover_server(&opts)?.compress(&opts, receipt) {
                Ok(wrapped) => {
                    eprintln!("Groth16 proof done in {:.0?}", start.elapsed());
                    return Ok(wrapped);
                }
                Err(e) => eprintln!("Groth16, attempt {attempt}: {e:#}"),
            }
        }
        bail!("no Groth16 proof. The container's own message is hidden; run it on $RISC0_WORK_DIR to see it")
    }
}

/// `dry` runs the same programs without proofs and stops before Groth16: it shows the work ahead, and that no program
/// refuses.
#[cfg(feature = "prove")]
fn prove(compliance: &ComplianceWitness, logics: &[TokenTransferWitness], dry: bool) -> Result<(AggregationInstance, Vec<u8>, Vec<u8>)> {
    use anoma_rm_risc0::action::Action;
    use anoma_rm_risc0::aggregation_instance::{abi_decode_instance, abi_encode_instance};
    use anoma_rm_risc0::compliance_unit::{self, ComplianceUnit};
    use anoma_rm_risc0::constants::{BATCH_AGGREGATION_EVM_PK, BATCH_AGGREGATION_EVM_VK, COMPLIANCE_PK};
    use anoma_rm_risc0::logic_proof::{self, LogicProver, LogicVerifier};
    use anoma_rm_risc0::proving_system::{JournalEncoding, encode_seal};
    use anoma_rm_risc0::transaction::{self, Aggregation, Delta, Transaction};
    use anoma_rm_risc0::delta_proof;
    use anomapay_erc20_library::TransferLogic;
    use risc0_zkvm::{ExecutorEnv, Groth16ReceiptVerifierParameters, compute_image_id, sha::Digestible};

    let verifying_key = TransferLogic::verifying_key();
    ensure!(verifying_key == digest(TRANSFER_CIRCUIT)?, "the library has another circuit");
    let mut logic_verifier_inputs = Vec::new();
    for (position, logic) in logics.iter().enumerate() {
        let name = format!("transfer proof {} of {}", position + 1, logics.len());
        let receipt = guest::run(&name, ExecutorEnv::builder().write(logic)?, TransferLogic::proving_key(), dry)?;
        let proof = LogicVerifier { proof: bincode::serialize(&receipt.inner)?, instance: receipt.journal.bytes, verifying_key };
        logic_verifier_inputs.push(logic_proof::verifier_to_input(proof).map_err(|e| anyhow!("{e}"))?);
    }
    let receipt = guest::run("compliance proof", ExecutorEnv::builder().write(compliance)?, COMPLIANCE_PK, dry)?;
    let compliance_unit = ComplianceUnit { proof: bincode::serialize(&receipt.inner)?, instance: receipt.journal.bytes };
    let kinds = compliance_unit::get_instance(&compliance_unit).map_err(|e| anyhow!("{e}"))?.kind_tree_root;

    let witness = delta_proof::from_bytes_vec(&[compliance.rcv.clone()]).map_err(|e| anyhow!("{e}"))?;
    let actions = vec![Action { compliance_unit, logic_verifier_inputs }];
    // The same steps as `transaction::aggregate`, which cannot limit the size of a segment.
    let mut env = ExecutorEnv::builder();
    let batch = transaction::aggregation_witness(&actions, COMPLIANCE_VK, &mut env).map_err(|e| anyhow!("{e}"))?;
    let receipt = guest::run("aggregation proof", env.write(&batch)?, BATCH_AGGREGATION_EVM_PK, dry)?;
    let journal = &receipt.journal;
    let instance = abi_decode_instance(&journal.bytes).map_err(|e| anyhow!("{e}"))?;

    // All that can be checked without the last proof is checked before it, so that `dry` finds these mistakes too.
    ensure!(abi_encode_instance(instance.clone()) == journal.bytes, "the journal changes when it is encoded again");
    ensure!(compute_image_id(BATCH_AGGREGATION_EVM_PK)? == BATCH_AGGREGATION_EVM_VK, "another aggregation program");
    let mut tx = transaction::generate_delta_proof(Transaction::create(actions, Delta::Witness(witness)))
        .map_err(|e| anyhow!("delta proof: {e}"))?;
    tx.aggregation = Some(Aggregation { proof: Vec::new(), instance: instance.clone() });
    tx.actions = None;
    let Delta::Proof(delta) = &tx.delta_proof else { anyhow::bail!("no delta proof") };
    let delta_bytes = delta.to_bytes().to_vec();
    transaction::delta(&tx).and_then(|d| delta_proof::verify(delta, &d)).map_err(|e| anyhow!("delta: {e}"))?;
    transaction::nf_duplication_check(&tx).map_err(|e| anyhow!("nullifiers: {e}"))?;
    transaction::kind_tree_root_check(&tx, kinds).map_err(|e| anyhow!("kind tree: {e}"))?;
    if dry {
        let selector = Groth16ReceiptVerifierParameters::default().digest();
        let states = [&selector.as_bytes()[..4], BATCH_AGGREGATION_EVM_VK.as_bytes(), journal.digest().as_bytes()].concat();
        return Ok((instance, delta_bytes, states));
    }

    let wrapped = guest::wrap(&receipt)?;
    let proof = bincode::serialize(&wrapped.inner)?;
    let seal = encode_seal(&proof).map_err(|e| anyhow!("{e}"))?;
    tx.aggregation = Some(Aggregation { proof, instance: instance.clone() });
    transaction::verify(&tx, kinds, JournalEncoding::Abi).map_err(|e| anyhow!("the finished transaction: {e}"))?;
    Ok((instance, delta_bytes, seal))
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
        "prove" | "dry" => {
            let (instance, delta, seal) = prove(&compliance, &logics, mode == "dry")?;
            output(&instance, &delta, &seal)
        }
        other => anyhow::bail!("unknown mode {other:?}: use `check`, `dry` or `prove`"),
    };
    println!("{out}");
    Ok(())
}
