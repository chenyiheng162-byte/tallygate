// A private payment through AnomaPay's own mainnet contracts on a local fork of BNB Smart Chain, then the pass.
// PROVER=<path> also runs AnomaPay's circuits, without a proof, on every transaction.
// REAL: protocol adapter, commitment tree, nullifier set, delta check, ERC-20 forwarder, Permit2 and USDT, all from the
// forked chain. SIMULATED by default: the RISC Zero verifier is replaced (AcceptAnyProof). With PROOFS=<directory>
// nothing is replaced and every transaction carries a real Groth16 proof that `real-proof.yml` made. REHEARSE=1 with it
// takes the output of `tallygate-prover dry` instead, and RehearsalVerifier in place of the real one.
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import hre from 'hardhat';
import { encodeAbiParameters, erc20Abi, keccak256, parseEther, parseAbi, parseEventLogs, toHex } from 'viem';
import * as note from '../src/note.js';
import { ADAPTER, FORWARDER, PERMIT2, USDT, adapterAbi, forwarderAbi, routerAbi, verifierAbi } from '../src/anomapay.js';
import { STATUS, gateCall, readAnswer } from '../src/live.js';
import { PLAN, PROOFS, actionTreeRoot, deposited, person, plan, random32, received, savePlan, signDeposit, spent, transaction, withdrawn } from './pool.mjs';

const PRICE = parseEther('5');
const DEPOSIT = parseEther('20');
const REHEARSE = Boolean(PROOFS && process.env.REHEARSE);
const REAL_PROOFS = Boolean(PROOFS) && !REHEARSE;
// Only the purchase itself is proved. The attacks need the replaced verifier.
const ONLY_PURCHASE = Boolean(PLAN || PROOFS);
const CIRCUITS = Boolean(process.env.PROVER);
const PROOF = REAL_PROOFS ? 'groth16' : CIRCUITS ? 'circuit constraints checked, proof stubbed' : 'stubbed';
let viem, pub, rpc, buyer, seller, fresh, relayer, gate, logicRef, selector, kinds, itemId, verifierFacts, verifier, start;
const leaves = []; // every note created since `start`, the edge of the mainnet tree at the fork
const shop = person();
const buyerKeys = person();
const run = {};

const read = (functionName, args = [], blockNumber) => pub.readContract({ address: ADAPTER, abi: adapterAbi, functionName, args, blockNumber });
const edge = async () => new note.TreeEdge(Number(await read('commitmentCount')), [...(await read('commitmentTreeLeftSiblings'))]);
/** The tree as it is now. A wallet that spends from the newest root does not show when its note was made. */
const tree = () => new note.TreeEdge(start.base, start.left, [...leaves]);
async function execute(resources, sender = relayer) {
  const tx = await transaction(resources, selector, kinds);
  if (PROOFS) {
    const flip = (hex, at) => hex.slice(0, at) + (hex[at] === '0' ? '1' : '0') + hex.slice(at + 1);
    await assert.rejects(pub.simulateContract({
      address: ADAPTER, abi: adapterAbi, functionName: 'execute', args: [{ ...tx, aggregationProof: flip(tx.aggregationProof, 100) }], account: sender.account,
    }), 'a damaged proof must not pass');
  }
  const hash = await sender.writeContract({ address: ADAPTER, abi: adapterAbi, functionName: 'execute', args: [tx], gas: 14_000_000n });
  const receipt = await pub.waitForTransactionReceipt({ hash });
  assert.equal(receipt.status, 'success');
  leaves.push(...parseEventLogs({ abi: adapterAbi, logs: receipt.logs, eventName: 'ActionExecuted' }).flatMap((e) => e.args.commitments));
  assert.equal(tree().root(), await read('latestCommitmentTreeRoot'));
  return receipt;
}
const token = (quantity, owner, extra = {}) => ({
  logicRef, labelRef: note.labelRef(FORWARDER, USDT), quantity, valueRef: owner.valueRef, isEphemeral: false,
  nkCommitment: owner.nkCommitment, randSeed: random32(), ...extra,
});
const accountRef = (a) => a.toLowerCase().padEnd(66, '0');

/** Deposits from the buyer's account and returns the note that the buyer then holds in the pool. */
async function deposit(amount) {
  const source = token(amount, buyerKeys, { isEphemeral: true, valueRef: accountRef(buyer.account.address), nonce: random32() });
  const nf = note.nullifier(source, buyerKeys.nullifierKey);
  const mine = token(amount, buyerKeys, { nonce: note.createdNonce(0, [nf]) });
  const root = actionTreeRoot([nf, note.commitment(mine)]);
  const permit = await signDeposit({ wallet: buyer, token: USDT, amount, root });
  return { mine, tx: await execute([deposited(source, buyerKeys, permit), received(mine, buyerKeys)], buyer), root: tree().root() };
}

/** Pays the shop inside the pool. `change` lets a test damage the shop's note, `owner` is who receives it. */
async function pay(mine, order, change = {}, owner = shop) {
  const nf = note.nullifier(mine, buyerKeys.nullifierKey);
  const item = await gate.read.item([order.itemId]);
  const paid = { ...note.orderNote({ logicRef, forwarder: FORWARDER, item, order, nonce: note.createdNonce(0, [nf]) }), ...change };
  const rest = token(mine.quantity - paid.quantity, buyerKeys, { nonce: note.createdNonce(1, [nf]) });
  const out = paid.isEphemeral ? withdrawn(paid, buyer.account.address) : received(paid, owner);
  const spentFrom = tree();
  const tx = await execute([spent(mine, buyerKeys, spentFrom), out, received(rest, buyerKeys)]);
  const after = tree();
  const at = after.path(note.commitment(paid));
  return { paid, spentFrom: spentFrom.root(), root: after.root(), receipt: { salt: order.salt, nonce: paid.nonce, leafIndex: BigInt(at.leafIndex), siblings: at.siblings }, tx };
}
const orderFor = (holder, id = itemId) => ({ chainId: 56, gate: gate.address, itemId: id, holder, salt: random32() });
/** The contract's answer, which the JavaScript check must share as long as the item exists and AnomaPay runs. */
async function status(id, holder, receipt) {
  const [code, commitment] = await gate.read.check([id, holder, receipt]);
  const item = await gate.read.item([id]);
  if (item.price > 0n && !(await read('paused'))) {
    const input = { logicRef, forwarder: FORWARDER, item, order: { chainId: 56, gate: gate.address, itemId: id, holder }, receipt };
    const { root } = note.checkReceipt({ ...input, isRoot: () => true, isUsed: () => false });
    const known = await read('isCommitmentTreeRootHistorical', [root]);
    const used = await gate.read.used([commitment]);
    const mine = note.checkReceipt({ ...input, isRoot: () => known, isUsed: () => used });
    assert.deepEqual([mine.status, mine.commitment], [STATUS[code], commitment], 'JavaScript and Solidity disagree');
  }
  return STATUS[code];
}

/** The router names an emergency stop, which names the real verifier. */
async function findVerifier() {
  const router = await read('RISC_ZERO_VERIFIER_ROUTER');
  const stop = await pub.readContract({ address: router, abi: routerAbi, functionName: 'getVerifier', args: [selector] });
  const ask = (address, functionName) => pub.readContract({ address, abi: verifierAbi, functionName });
  const inner = await ask(stop, 'verifier');
  const [version, sel, root0, root1, id] = await Promise.all(['VERSION', 'SELECTOR', 'CONTROL_ROOT_0', 'CONTROL_ROOT_1', 'BN254_CONTROL_ID'].map((f) => ask(inner, f)));
  verifierFacts = { version, selector: sel, root0, root1, id };
  // Before anything is replaced: the verifier that AnomaPay uses refuses a proof made of zeros.
  const nothing = '0x' + '0'.repeat(64);
  await assert.rejects(pub.readContract({ address: router, abi: routerAbi, functionName: 'verify', args: [selector + '0'.repeat(512), nothing, nothing] }), /reverted/);
  return stop;
}
async function replaceVerifier(rpc, verifier) {
  // From an account of its own: otherwise the gate would get another address in a run with real proofs, and those
  // proofs name the gate.
  const other = (await viem.getWalletClients())[4];
  const stub = await viem.deployContract(REHEARSE ? 'RehearsalVerifier' : 'AcceptAnyProof', [], { client: { wallet: other } });
  await rpc.setCode({ address: verifier, bytecode: await pub.getCode({ address: stub.address }) });
}

before(async () => {
  // The state of the forked block, as the first run read it. An ordinary node has forgotten it after some minutes.
  if (PROOFS && existsSync(`${PROOFS}/rpc_cache`)) cpSync(`${PROOFS}/rpc_cache`, 'cache/edr-fork-cache/rpc_cache', { recursive: true });
  const { forking } = hre.config.networks.bscFork;
  const connection = await hre.network.connect({ network: 'bscFork', override: {
    forking: { url: await forking.url.get(), ...(plan.forkBlock && { blockNumber: Number(plan.forkBlock) }) },
  } });
  viem = connection.viem;
  pub = await viem.getPublicClient();
  const forkBlock = String(await pub.getBlockNumber());
  [buyer, seller, fresh, relayer] = await viem.getWalletClients();
  rpc = await viem.getTestClient();
  await rpc.mine({ blocks: 1 });
  selector = await read('RISC_ZERO_VERIFIER_SELECTOR');
  kinds = await read('EMPTY_KIND_TREE_ROOT');
  logicRef = await pub.readContract({ address: FORWARDER, abi: forwarderAbi, functionName: 'getLogicRef' });
  verifier = await findVerifier();
  if (!REAL_PROOFS) await replaceVerifier(rpc, verifier);
  const slot = keccak256(encodeAbiParameters([{ type: 'address' }, { type: 'uint256' }], [buyer.account.address, 1n]));
  await rpc.setStorageAt({ address: USDT, index: slot, value: toHex(parseEther('100'), { size: 32 }) });
  await buyer.writeContract({ address: USDT, abi: erc20Abi, functionName: 'approve', args: [PERMIT2, 2n ** 256n - 1n] });
  gate = await viem.deployContract('Tallygate', [FORWARDER]);
  if (PLAN) savePlan({ forkBlock, gate: gate.address });
  if (PROOFS) assert.equal(gate.address, plan.gate, 'the proofs are for another gate');
  await gate.write.list([USDT, PRICE, shop.valueRef, shop.nkCommitment], { account: seller.account });
  itemId = 0n;
  run.forkBlock = String(await pub.getBlockNumber());
  start = await edge();
  run.edge = { count: start.base, left: start.left };
  run.gateCode = await pub.getCode({ address: gate.address });
});

test('the gate finds the adapter through the forwarder', async () => {
  assert.equal((await gate.read.ADAPTER()).toLowerCase(), ADAPTER.toLowerCase());
});

test('the rebuilt edge gives the real mainnet root', async () => {
  assert.equal((await edge()).root(), await read('latestCommitmentTreeRoot'));
});

test('the deployed verifier accepts proofs of the version the prover is pinned to', async () => {
  // ALLOWED_CONTROL_ROOT and BN254_IDENTITY_CONTROL_ID of risc0-circuit-recursion 4.2.0, as in prover/Cargo.lock.
  const CONTROL_ROOT = '361e9e5b78c94f38bce5bb51b4c8c0464ade2e6b1a57500bb857a33443d0d775';
  const IDENTITY_ID = '1b90cf3d85c89ffd1c5f66fa9749337ac1993615888ba7f92b0cb59a01369706';
  const lock = readFileSync('prover/Cargo.lock', 'utf8');
  assert.match(lock, /name = "risc0-circuit-recursion"\nversion = "4\.2\.0"/);
  assert.match(lock, /name = "risc0-zkvm"\nversion = "3\.2\.0"/);
  const reversed = (h) => '0x' + h.match(/../g).reverse().join('');
  assert.deepEqual(verifierFacts, { version: '3.2.0', selector, root0: reversed(CONTROL_ROOT.slice(0, 32)), root1: reversed(CONTROL_ROOT.slice(32)), id: reversed(IDENTITY_ID) });
});

test('a listing without a token, a price or the shop keys is refused', async () => {
  const good = [USDT, PRICE, shop.valueRef, shop.nkCommitment];
  const count = await gate.read.itemCount();
  for (const [at, zero] of [[0, '0x' + '0'.repeat(40)], [1, 0n], [2, '0x' + '0'.repeat(64)], [3, '0x' + '0'.repeat(64)]]) {
    await assert.rejects(gate.write.list(good.with(at, zero), { account: seller.account }), /BadItem/);
  }
  assert.equal(await gate.read.itemCount(), count);
});

test('JS and Solidity derive the same seed', async () => {
  const order = orderFor(fresh.account.address);
  assert.equal(note.orderSeed(order), await gate.read.orderSeed([order.itemId, order.holder, order.salt]));
});

test('private payment, then a pass for an account that never held the money', async () => {
  const wallet = await deposit(DEPOSIT);
  const holder = fresh.account.address;
  const order = orderFor(holder);
  await deposit(DEPOSIT / 2n); // another deposit comes in between
  const pool = await pub.readContract({ address: USDT, abi: erc20Abi, functionName: 'balanceOf', args: [FORWARDER] });
  const p = await pay(wallet.mine, order);
  assert.equal(await pub.readContract({ address: USDT, abi: erc20Abi, functionName: 'balanceOf', args: [FORWARDER] }), pool, 'no token moves in a private payment');
  assert.ok(!p.tx.logs.some((l) => l.address.toLowerCase() === USDT.toLowerCase()));

  const payment = await pub.getTransaction({ hash: p.tx.transactionHash });
  assert.equal(payment.from, relayer.account.address.toLowerCase(), 'a relayer sends the payment');
  assert.ok(!payment.input.toLowerCase().includes(buyer.account.address.slice(2).toLowerCase()), 'the payment does not name the paying wallet');
  assert.notEqual(p.spentFrom, wallet.root, 'the payment does not point at the deposit');

  assert.equal(await status(itemId, holder, p.receipt), 'Valid');
  assert.equal(await status(itemId, buyer.account.address, p.receipt), 'NotInPool', 'another holder');
  assert.equal(await status(itemId, holder, { ...p.receipt, salt: random32() }), 'NotInPool', 'another salt');
  assert.equal(await status(itemId, holder, { ...p.receipt, leafIndex: p.receipt.leafIndex ^ 1n }), 'NotInPool', 'another place');
  assert.equal(await status(9n, holder, p.receipt), 'NoSuchItem');
  await gate.write.list([USDT, PRICE + 1n, shop.valueRef, shop.nkCommitment], { account: seller.account });
  assert.equal(await status(1n, holder, p.receipt), 'NotInPool', 'another item');

  const hash = await gate.write.claim([itemId, holder, p.receipt], { account: relayer.account });
  const claim = await pub.waitForTransactionReceipt({ hash });
  assert.equal(await gate.read.passes([itemId, holder]), 1n);
  const sent = (await pub.getTransaction({ hash })).input.toLowerCase();
  assert.ok(!sent.includes(buyer.account.address.slice(2).toLowerCase()), 'the claim does not name the paying wallet');
  assert.equal(await status(itemId, holder, p.receipt), 'AlreadyUsed');
  await assert.rejects(gate.write.claim([itemId, holder, p.receipt], { account: relayer.account }), /BadReceipt/);

  // The money really is the shop's: it can spend the note, here straight out to its own account.
  const nf = note.nullifier(p.paid, shop.nullifierKey);
  const out = { ...token(PRICE, shop), isEphemeral: true, valueRef: accountRef(seller.account.address), nonce: note.createdNonce(0, [nf]) };
  await execute([spent(p.paid, shop, tree()), withdrawn(out, seller.account.address)]);
  assert.equal(await pub.readContract({ address: USDT, abi: erc20Abi, functionName: 'balanceOf', args: [seller.account.address] }), PRICE);

  Object.assign(run, {
    item: { ...(await gate.read.item([itemId])), price: String(PRICE) }, order: { ...order, itemId: '0' },
    receipt: { ...p.receipt, leafIndex: String(p.receipt.leafIndex) }, commitment: note.commitment(p.paid), root: p.root, logicRef,
    gas: { deposit: String(wallet.tx.gasUsed), payment: String(p.tx.gasUsed), claim: String(claim.gasUsed) },
    payer: buyer.account.address, forwarder: FORWARDER, adapter: ADAPTER, proof: PROOF,
  });
  if (process.env.RECORD) writeFileSync(REAL_PROOFS ? `${PROOFS}/run.json` : 'evidence/fork-run.json', JSON.stringify(run, null, 2) + '\n');
});

test('payments that must not open the gate', { skip: ONLY_PURCHASE }, async () => {
  const holder = fresh.account.address;
  const [toBuyer, toAccount] = [{ valueRef: buyerKeys.valueRef, nkCommitment: buyerKeys.nkCommitment }, { valueRef: accountRef(buyer.account.address) }];
  for (const [name, change, owner] of [
    ['too little', { quantity: PRICE - 1n }],
    ['to somebody else', toBuyer, buyerKeys],
    ['to keys the shop cannot spend with', { nkCommitment: buyerKeys.nkCommitment }],
    ['a withdrawal to oneself', { isEphemeral: true, ...toAccount }],
    ['without the order in the seed', { randSeed: random32() }],
  ]) {
    const { mine } = await deposit(DEPOSIT / 2n);
    const p = await pay(mine, orderFor(holder), change, owner);
    assert.equal(await status(itemId, holder, p.receipt), 'NotInPool', name);
  }
  // A withdrawal that carries the shop's keys. AnomaPay's circuit refuses it; without the circuit, the gate does.
  const { mine } = await deposit(DEPOSIT / 2n);
  const dressedUp = pay(mine, orderFor(holder), { isEphemeral: true });
  if (CIRCUITS) await assert.rejects(dressedUp, /the prover stopped/);
  else assert.equal(await status(itemId, holder, (await dressedUp).receipt), 'NotInPool');
});

test('the page runs this contract: same code, same answers through state overrides', { skip: ONLY_PURCHASE }, async () => {
  const saved = JSON.parse(readFileSync('evidence/fork-run.json', 'utf8'));
  if (!process.env.RECORD) assert.equal(saved.gateCode, run.gateCode, 'record the run again: RECORD=1 npm run test:fork');
  const order = { ...orderFor(random32().slice(0, 42)), gate: '0x' + '7a'.repeat(20) };
  const item = await gate.read.item([itemId]);
  const paid = note.orderNote({ logicRef, forwarder: FORWARDER, item, order, nonce: random32() });
  const pretended = new note.TreeEdge(start.base, start.left, [...leaves, note.commitment(paid)]);
  const receipt = { salt: order.salt, nonce: paid.nonce, ...pretended.path(note.commitment(paid)) };
  const ask = async (extra) => readAnswer(await pub.request({
    method: 'eth_call', params: gateCall({ gate: order.gate, code: run.gateCode, item, order, receipt, root: pretended.root(), ...extra }),
  }));
  assert.deepEqual(await ask(), { status: 'Valid', commitment: note.commitment(paid) });
  assert.equal((await ask({ root: undefined })).status, 'NotInPool');
  assert.equal((await ask({ order: { ...order, holder: fresh.account.address } })).status, 'NotInPool');
  assert.equal((await ask({ used: note.commitment(paid) })).status, 'AlreadyUsed');
});

test('the gate stays shut while AnomaPay is paused or its token logic is denied', { skip: ONLY_PURCHASE }, async () => {
  const { mine } = await deposit(DEPOSIT / 2n);
  const p = await pay(mine, orderFor(fresh.account.address));
  assert.equal(await status(itemId, fresh.account.address, p.receipt), 'Valid');
  const owner = await read('owner');
  await rpc.impersonateAccount({ address: owner });
  await rpc.setBalance({ address: owner, value: parseEther('1') });
  const admin = await viem.getWalletClient(owner);
  // A denial cannot be taken back, so each side is tried on a snapshot.
  for (const consumed of [false, true]) {
    const before = await rpc.snapshot();
    await admin.writeContract({ address: ADAPTER, abi: adapterAbi, functionName: 'denyLogicRefs', args: [[{ logicRef, consumed }]] });
    const [code] = await gate.read.check([itemId, fresh.account.address, p.receipt]);
    assert.equal(STATUS[code], 'LogicDenied');
    await rpc.revert({ id: before });
  }
  // The emergency stop of the RISC Zero verifier, with the adapter itself still running. The stand-in answers
  // `true` to every call, `paused()` included.
  const running = await rpc.snapshot();
  await rpc.setCode({ address: verifier, bytecode: '0x600160005260206000f3' });
  const verifierPaused = pub.readContract({ address: ADAPTER, abi: parseAbi(['function riscZeroVerifierPaused() view returns (bool)']), functionName: 'riscZeroVerifierPaused' });
  assert.deepEqual([await read('paused'), await verifierPaused], [false, true]);
  const [stopped] = await gate.read.check([itemId, fresh.account.address, p.receipt]);
  assert.equal(STATUS[stopped], 'AnomaPayPaused');
  await rpc.revert({ id: running });
  await admin.writeContract({ address: ADAPTER, abi: adapterAbi, functionName: 'pause' });
  assert.equal(await status(itemId, fresh.account.address, p.receipt), 'AnomaPayPaused');
});
