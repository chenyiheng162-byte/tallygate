// A private payment through AnomaPay's own mainnet contracts on a local fork of BNB Smart Chain, then the pass.
// REAL: protocol adapter, commitment tree, nullifier set, delta check, ERC-20 forwarder, Permit2 and USDT, all from the
// forked chain. SIMULATED by default: the RISC Zero verifier is replaced (AcceptAnyProof). With PROVER_MODE=prove
// nothing is replaced and every transaction carries a real Groth16 proof.
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import hre from 'hardhat';
import { encodeAbiParameters, erc20Abi, keccak256, parseEther, parseEventLogs, toHex } from 'viem';
import * as note from '../src/note.js';
import { ADAPTER, FORWARDER, PERMIT2, USDT, adapterAbi, forwarderAbi, routerAbi, verifierAbi } from '../src/anomapay.js';
import { actionTreeRoot, deposited, person, random32, received, signDeposit, spent, transaction, withdrawn } from './pool.mjs';

const PRICE = parseEther('5');
const DEPOSIT = parseEther('20');
const REAL_PROOFS = Boolean(process.env.PROVER) && process.env.PROVER_MODE === 'prove';
const PROOF = REAL_PROOFS ? 'groth16' : process.env.PROVER ? 'constraints checked, proof stubbed' : 'stubbed';
const Status = ['Valid', 'NoSuchItem', 'AnomaPayPaused', 'LogicDenied', 'NotInPool', 'AlreadyUsed'];
let viem, pub, buyer, seller, fresh, relayer, gate, logicRef, selector, kinds, itemId, verifierFacts;
const shop = person();
const buyerKeys = person();
const run = {};

const read = (functionName, args = [], blockNumber) => pub.readContract({ address: ADAPTER, abi: adapterAbi, functionName, args, blockNumber });
const edge = async () => new note.TreeEdge(Number(await read('commitmentCount')), [...(await read('commitmentTreeLeftSiblings'))]);
async function execute(resources) {
  const tx = await transaction(resources, selector, kinds);
  if (REAL_PROOFS) {
    const flip = (hex, at) => hex.slice(0, at) + (hex[at] === '0' ? '1' : '0') + hex.slice(at + 1);
    await assert.rejects(pub.simulateContract({
      address: ADAPTER, abi: adapterAbi, functionName: 'execute', args: [{ ...tx, aggregationProof: flip(tx.aggregationProof, 100) }], account: buyer.account,
    }), 'a damaged proof must not pass');
  }
  const hash = await buyer.writeContract({ address: ADAPTER, abi: adapterAbi, functionName: 'execute', args: [tx], gas: 14_000_000n });
  const receipt = await pub.waitForTransactionReceipt({ hash });
  assert.equal(receipt.status, 'success');
  const leaves = parseEventLogs({ abi: adapterAbi, logs: receipt.logs, eventName: 'ActionExecuted' }).flatMap((e) => e.args.commitments);
  return { receipt, leaves };
}
const token = (quantity, owner, extra = {}) => ({
  logicRef, labelRef: note.labelRef(FORWARDER, USDT), quantity, valueRef: owner.valueRef, isEphemeral: false,
  nkCommitment: owner.nkCommitment, randSeed: random32(), ...extra,
});
const accountRef = (a) => a.toLowerCase().padEnd(66, '0');

/** Deposits, returns the buyer's note with its place in the tree. */
async function deposit(amount) {
  const start = await edge();
  const source = token(amount, buyerKeys, { isEphemeral: true, valueRef: accountRef(buyer.account.address), nonce: random32() });
  const nf = note.nullifier(source, buyerKeys.nullifierKey);
  const mine = token(amount, buyerKeys, { nonce: note.createdNonce(0, [nf]) });
  const root = actionTreeRoot([nf, note.commitment(mine)]);
  const permit = await signDeposit({ wallet: buyer, token: USDT, amount, root });
  const done = await execute([deposited(source, buyerKeys, permit), received(mine, buyerKeys)]);
  const tree = new note.TreeEdge(start.base, start.left, done.leaves);
  assert.equal(tree.root(), await read('latestCommitmentTreeRoot'));
  return { mine, tree, ...done };
}

/** Pays the shop inside the pool. `change` lets a test damage the shop's note. */
async function pay(from, order, change = {}) {
  const start = await edge();
  const nf = note.nullifier(from.mine, buyerKeys.nullifierKey);
  const item = await gate.read.item([order.itemId]);
  const paid = { ...note.orderNote({ logicRef, forwarder: FORWARDER, item, order, nonce: note.createdNonce(0, [nf]) }), ...change };
  const rest = token(from.mine.quantity - paid.quantity, buyerKeys, { nonce: note.createdNonce(1, [nf]) });
  const out = paid.isEphemeral ? withdrawn(paid, buyer.account.address) : received(paid, shop);
  const done = await execute([spent(from.mine, buyerKeys, from.tree), out, received(rest, buyerKeys)]);
  const tree = new note.TreeEdge(start.base, start.left, done.leaves);
  const at = tree.path(note.commitment(paid));
  return { paid, mine: rest, tree, receipt: { salt: order.salt, nonce: paid.nonce, leafIndex: BigInt(at.leafIndex), siblings: at.siblings }, tx: done.receipt };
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
    assert.deepEqual([mine.status, mine.commitment], [Status[code], commitment], 'JavaScript and Solidity disagree');
  }
  return Status[code];
}

/** The router names an emergency stop, which names the real verifier. */
async function findVerifier() {
  const router = await read('RISC_ZERO_VERIFIER_ROUTER');
  const stop = await pub.readContract({ address: router, abi: routerAbi, functionName: 'getVerifier', args: [selector] });
  const ask = (address, functionName) => pub.readContract({ address, abi: verifierAbi, functionName });
  const inner = await ask(stop, 'verifier');
  const [version, sel, root0, root1, id] = await Promise.all(['VERSION', 'SELECTOR', 'CONTROL_ROOT_0', 'CONTROL_ROOT_1', 'BN254_CONTROL_ID'].map((f) => ask(inner, f)));
  verifierFacts = { version, selector: sel, root0, root1, id };
  return stop;
}
async function replaceVerifier(rpc, verifier) {
  const stub = await viem.deployContract('AcceptAnyProof');
  await rpc.setCode({ address: verifier, bytecode: await pub.getCode({ address: stub.address }) });
}

before(async () => {
  const connection = await hre.network.connect('bscFork');
  viem = connection.viem;
  pub = await viem.getPublicClient();
  [buyer, seller, fresh, relayer] = await viem.getWalletClients();
  const rpc = await viem.getTestClient();
  await rpc.mine({ blocks: 1 });
  selector = await read('RISC_ZERO_VERIFIER_SELECTOR');
  kinds = await read('EMPTY_KIND_TREE_ROOT');
  logicRef = await pub.readContract({ address: FORWARDER, abi: forwarderAbi, functionName: 'getLogicRef' });
  const verifier = await findVerifier();
  if (!REAL_PROOFS) await replaceVerifier(rpc, verifier);
  const slot = keccak256(encodeAbiParameters([{ type: 'address' }, { type: 'uint256' }], [buyer.account.address, 1n]));
  await rpc.setStorageAt({ address: USDT, index: slot, value: toHex(parseEther('100'), { size: 32 }) });
  await buyer.writeContract({ address: USDT, abi: erc20Abi, functionName: 'approve', args: [PERMIT2, 2n ** 256n - 1n] });
  gate = await viem.deployContract('Tallygate', [FORWARDER]);
  await gate.write.list([USDT, PRICE, shop.valueRef, shop.nkCommitment], { account: seller.account });
  itemId = 0n;
  run.forkBlock = String(await pub.getBlockNumber());
  run.edge = { count: Number(await read('commitmentCount')), left: await read('commitmentTreeLeftSiblings') };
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

test('JS and Solidity derive the same seed', async () => {
  const order = orderFor(fresh.account.address);
  assert.equal(note.orderSeed(order), await gate.read.orderSeed([order.itemId, order.holder, order.salt]));
});

test('private payment, then a pass for an account that never held the money', async () => {
  const wallet = await deposit(DEPOSIT);
  const holder = fresh.account.address;
  const order = orderFor(holder);
  const pool = await pub.readContract({ address: USDT, abi: erc20Abi, functionName: 'balanceOf', args: [FORWARDER] });
  const p = await pay(wallet, order);
  assert.equal(await pub.readContract({ address: USDT, abi: erc20Abi, functionName: 'balanceOf', args: [FORWARDER] }), pool, 'no token moves in a private payment');
  assert.ok(!p.tx.logs.some((l) => l.address.toLowerCase() === USDT.toLowerCase()));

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
  await execute([spent(p.paid, shop, p.tree), withdrawn(out, seller.account.address)]);
  assert.equal(await pub.readContract({ address: USDT, abi: erc20Abi, functionName: 'balanceOf', args: [seller.account.address] }), PRICE);

  Object.assign(run, {
    item: { ...(await gate.read.item([itemId])), price: String(PRICE) }, order: { ...order, itemId: '0' },
    receipt: { ...p.receipt, leafIndex: String(p.receipt.leafIndex) }, commitment: note.commitment(p.paid), root: p.tree.root(), logicRef,
    gas: { deposit: String(wallet.receipt.gasUsed), payment: String(p.tx.gasUsed), claim: String(claim.gasUsed) },
    payer: buyer.account.address, forwarder: FORWARDER, adapter: ADAPTER, proof: PROOF,
  });
  if (process.env.RECORD) writeFileSync(REAL_PROOFS ? 'evidence/real-proof-run.json' : 'evidence/fork-run.json', JSON.stringify(run, null, 2) + '\n');
});

test('payments that must not open the gate', { skip: Boolean(process.env.PROVER) }, async () => {
  const holder = fresh.account.address;
  for (const [name, change] of Object.entries({
    'too little': { quantity: PRICE - 1n },
    'to somebody else': { valueRef: buyerKeys.valueRef, nkCommitment: buyerKeys.nkCommitment },
    'to keys the shop cannot spend with': { nkCommitment: buyerKeys.nkCommitment },
    'a withdrawal to oneself dressed up as a payment': { isEphemeral: true },
    'without the order in the seed': { randSeed: random32() },
  })) {
    const wallet = await deposit(DEPOSIT / 2n);
    const p = await pay(wallet, orderFor(holder), change);
    assert.equal(await status(itemId, holder, p.receipt), 'NotInPool', name);
  }
});

test('the gate stays shut while AnomaPay is paused', { skip: REAL_PROOFS }, async () => {
  const wallet = await deposit(DEPOSIT / 2n);
  const p = await pay(wallet, orderFor(fresh.account.address));
  assert.equal(await status(itemId, fresh.account.address, p.receipt), 'Valid');
  const owner = await read('owner');
  const rpc = await viem.getTestClient();
  await rpc.impersonateAccount({ address: owner });
  await rpc.setBalance({ address: owner, value: parseEther('1') });
  await (await viem.getWalletClient(owner)).writeContract({ address: ADAPTER, abi: adapterAbi, functionName: 'pause' });
  assert.equal(await status(itemId, fresh.account.address, p.receipt), 'AnomaPayPaused');
});
