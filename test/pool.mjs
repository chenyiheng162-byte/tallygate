// Builds AnomaPay transactions for the fork test: real notes, nullifiers, tree paths, Permit2 signature and delta
// proof. By default the zero-knowledge proof is empty and contracts/test/AcceptAnyProof.sol lets it through.
// PROVER=<path of prover/target/release/tallygate-prover> hands every transaction to the real circuits:
// PROVER_MODE=check runs their constraints, PROVER_MODE=prove makes real proofs.
import { secp256k1 } from '@noble/curves/secp256k1.js';
import { encodeAbiParameters, concat, keccak256, toHex } from 'viem';
import { randomBytes } from 'node:crypto';
import { spawn } from 'node:child_process';
import assert from 'node:assert/strict';
import * as note from '../src/note.js';
import { FORWARDER, PERMIT2, USDT } from '../src/anomapay.js';

export const random32 = () => note.hex(randomBytes(32));

export function person() {
  const authority = secp256k1.utils.randomSecretKey();
  const [discovery, encryption] = [0, 1].map(() => secp256k1.getPublicKey(secp256k1.utils.randomSecretKey(), true));
  const auth = secp256k1.getPublicKey(authority, true);
  const nullifierKey = random32();
  const nkCommitment = note.hashBytes(note.bytes(nullifierKey));
  const body = new Uint8Array(135);
  body.set(auth, 0), body.set(discovery, 33), body.set(encryption, 66), body.set(note.bytes(nkCommitment), 99);
  new DataView(body.buffer).setUint32(131, note.crc32(body.subarray(0, 131)));
  return {
    nullifierKey, payAddress: body, ...note.sellerKeys(body), authoritySecret: note.hex(authority),
    authorityKey: note.hex(auth), discoveryKey: note.hex(discovery), encryptionKey: note.hex(encryption),
  };
}

export function actionTreeRoot(tags) {
  let layer = [...tags];
  while (layer.length & (layer.length - 1)) layer.push(note.EMPTY_LEAF);
  while (layer.length > 1) layer = layer.flatMap((x, i) => (i % 2 ? [] : [note.hashTwo(x, layer[i + 1])]));
  return layer[0];
}

const noData = { resourcePayload: [], discoveryPayload: [], externalPayload: [], applicationPayload: [] };
const appData = (call) => (call ? { ...noData, externalPayload: [{ deletionCriterion: 0, blob: call }] } : noData);
const spentBy = (n, owner, root, role, call) => ({
  note: n, role, consumed: true, tag: note.nullifier(n, owner.nullifierKey), logicRef: n.logicRef, commitmentTreeRoot: root, appData: appData(call),
});
const madeFrom = (n, role, call) => ({
  note: n, role, consumed: false, tag: note.commitment(n), logicRef: n.logicRef, commitmentTreeRoot: '0x' + '0'.repeat(64), appData: appData(call),
});

/** Tokens that come in from an account. `permit` is the result of `signDeposit`. */
export const deposited = (n, owner, permit) => spentBy(n, owner, note.EMPTY_LEAF, {
  kind: 'deposit', nullifierKey: owner.nullifierKey, account: permit.account, permitNonce: toHex(permit.nonce, { size: 32 }),
  permitDeadline: toHex(permit.deadline, { size: 32 }), permitSignature: permit.signature,
}, permit.call);
/** A note its owner spends. `tree` contains it. */
export const spent = (n, owner, tree) => spentBy(n, owner, tree.root(), {
  kind: 'spend', nullifierKey: owner.nullifierKey, authoritySecret: owner.authoritySecret, encryptionKey: owner.encryptionKey,
  ...tree.path(note.commitment(n)),
});
/** A note for the holder of a Pay Address. */
export const received = (n, { authorityKey, discoveryKey, encryptionKey }) =>
  madeFrom(n, { kind: 'pay', authorityKey, discoveryKey, encryptionKey });
/** Tokens that go out to an account. */
export const withdrawn = (n, account) => madeFrom(n, { kind: 'withdraw', account }, forwarderCall(encodeAbiParameters(
  [{ type: 'uint8' }, { type: 'address' }, { type: 'uint128' }, { type: 'address' }], [1, USDT, n.quantity, account],
)));

/** Signs the delta proof of one balanced action, whose delta is rcv * G. */
function signDelta(rcv, root) {
  const point = note.hex(secp256k1.getPublicKey(rcv, false).subarray(1));
  const sig = secp256k1.sign(note.bytes(keccak256(concat([root, point]))), rcv, { prehash: false, format: 'recovered' });
  return { x: BigInt(point.slice(0, 66)), y: BigInt('0x' + point.slice(66)), proof: concat([note.hex(sig.subarray(1)), toHex(27 + sig[0], { size: 1 })]) };
}
const emptySeal = (selector) => concat([selector, '0x' + '00'.repeat(256)]);

/** One balanced action as a protocol adapter transaction. */
export async function transaction(resources, selector, kindTreeRoot) {
  const actionRoot = actionTreeRoot(resources.map((r) => r.tag));
  if (process.env.PROVER) {
    const { rcv, ...tx } = await runProver({ forwarder: FORWARDER, token: USDT, resources });
    const [action] = tx.actions;
    action.unitDelta = { x: BigInt(action.unitDelta.x), y: BigInt(action.unitDelta.y) };
    // What JavaScript worked out and what the circuits say must agree.
    const facts = (r) => [r.consumed, r.tag, r.logicRef, r.commitmentTreeRoot, r.appData.externalPayload.map((b) => [Number(b.deletionCriterion), b.blob])];
    assert.deepEqual(action.resources.map(facts), resources.map(facts));
    assert.equal(action.actionTreeRoot, actionRoot);
    assert.equal(tx.kindTreeRoot, kindTreeRoot);
    if (rcv) {
      const delta = signDelta(note.bytes(rcv), actionRoot);
      assert.deepEqual(action.unitDelta, { x: delta.x, y: delta.y });
      return { ...tx, deltaProof: delta.proof, aggregationProof: emptySeal(selector) };
    }
    assert.equal(tx.aggregationProof.slice(0, 10), selector, 'the deployed verifier expects another proof version');
    return tx;
  }
  const { x, y, proof } = signDelta(secp256k1.utils.randomSecretKey(), actionRoot);
  return {
    actions: [{ resources, unitDelta: { x, y }, actionTreeRoot: actionRoot }],
    deltaProof: proof, aggregationProof: emptySeal(selector), kindTreeRoot,
  };
}

function runProver(job) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.env.PROVER, [process.env.PROVER_MODE ?? 'check'], { stdio: ['pipe', 'pipe', 'inherit'] });
    let out = '';
    child.stdout.on('data', (d) => (out += d));
    child.on('error', reject);
    child.on('close', (code) => (code === 0 ? resolve(JSON.parse(out)) : reject(new Error(`the prover stopped with code ${code}`))));
    child.stdin.end(JSON.stringify(job, (_, v) => (typeof v === 'bigint' ? String(v) : v)));
  });
}

const forwarderCall = (input) =>
  encodeAbiParameters([{ type: 'address' }, { type: 'bytes' }, { type: 'bytes' }], [FORWARDER, input, '0x']);

/** Signs the Permit2 message that lets AnomaPay's forwarder pull the deposit. */
export async function signDeposit({ wallet, token, amount, root }) {
  const nonce = BigInt(random32());
  const deadline = 2n ** 48n;
  const signature = await wallet.signTypedData({
    domain: { name: 'Permit2', chainId: 56, verifyingContract: PERMIT2 },
    types: {
      PermitWitnessTransferFrom: [
        { name: 'permitted', type: 'TokenPermissions' }, { name: 'spender', type: 'address' }, { name: 'nonce', type: 'uint256' },
        { name: 'deadline', type: 'uint256' }, { name: 'witness', type: 'Witness' },
      ],
      TokenPermissions: [{ name: 'token', type: 'address' }, { name: 'amount', type: 'uint256' }],
      Witness: [{ name: 'actionTreeRoot', type: 'bytes32' }],
    },
    primaryType: 'PermitWitnessTransferFrom',
    message: { permitted: { token, amount }, spender: FORWARDER, nonce, deadline, witness: { actionTreeRoot: root } },
  });
  const call = forwarderCall(encodeAbiParameters(
    [{ type: 'uint8' }, { type: 'address' }, { type: 'uint128' }, { type: 'uint256' }, { type: 'uint256' }, { type: 'address' },
      { type: 'bytes32' }, { type: 'bytes32' }, { type: 'bytes32' }, { type: 'uint8' }],
    [0, token, amount, nonce, deadline, wallet.account.address, root, signature.slice(0, 66), '0x' + signature.slice(66, 130), parseInt(signature.slice(130), 16)],
  ));
  return { account: wallet.account.address, nonce, deadline, signature, call };
}
