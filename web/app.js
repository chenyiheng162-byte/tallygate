import * as note from '../src/note.js';
import { gateCall, readAnswer } from '../src/live.js';
import { ADAPTER, FORWARDER, USDT } from '../src/anomapay.js';
import { DEFAULT_BSC_RPC, FALLBACK_BSC_RPC } from '../src/rpc.js';
import { STALE_BANNER, STALE_VERDICT, bannerText, verdictText } from '../src/verdict.js';

const RPC = [DEFAULT_BSC_RPC, FALLBACK_BSC_RPC];
const PRICE = 5n * 10n ** 18n;
const { edge: savedEdge, logicRef, item: shop, order: savedOrder } = FORK_RUN;
const $ = (id) => document.getElementById(id);
const random = (n = 32) => note.hex(crypto.getRandomValues(new Uint8Array(n)));
const short = (h) => `${h.slice(0, 8)}…${h.slice(-6)}`;

// ---- AnomaPay's tree on BNB Chain ----
let edge = savedEdge;
async function call(url, data, block) {
  return request(url, data ? 'eth_call' : 'eth_blockNumber', data ? [{ to: ADAPTER, data }, block] : []);
}
async function request(url, method, params) {
  const r = await fetch(url, {
    method: 'POST', headers: { 'content-type': 'application/json' }, signal: AbortSignal.timeout(8000),
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
  const { result, error } = await r.json();
  if (error || !result) throw new Error(error?.message ?? 'empty answer');
  return result;
}
const words = (h) => h.slice(2).match(/.{64}/g).map((w) => '0x' + w);
async function readEdge(url) {
  const block = await call(url);
  const [count, left, root] = await Promise.all(SELECTORS.map((s) => call(url, s, block)));
  return { block: Number(block), count: Number(count), left: words(left).slice(2), root };
}
// commitmentCount(), commitmentTreeLeftSiblings(), latestCommitmentTreeRoot()
const SELECTORS = ['0xc44956d1', '0x663cbf9d', '0xbdeb442d'];

(async () => {
  for (const url of RPC) {
    try {
      const live = await readEdge(url);
      const root = new note.TreeEdge(live.count, live.left).root();
      if (root !== live.root) throw new Error('the roots differ');
      edge = live;
      liveText = `AnomaPay holds ${live.count.toLocaleString('en')} notes on BNB Chain at block ${live.block.toLocaleString('en')}. `
        + `This page rebuilt the root of their tree from ${live.left.length} hashes and got ${short(root)}, the same as the contract. `;
      showLive();
      return;
    } catch { /* try the next node */ }
  }
  $('livetext').textContent = `BNB Chain did not answer, so this page uses the tree as it was at our test run: ${savedEdge.count.toLocaleString('en')} notes.`;
})();

// ---- The simulated purchase ----
const item = { token: USDT, price: PRICE, valueRef: shop.valueRef, nkCommitment: shop.nkCommitment };
const gate = savedOrder.gate;
const stranger = random(20);
let honest;
let liveText; // set once the live tree is in

/** A receipt made before the live tree arrived sits on the saved one, and the line says so only while it does. */
function showLive() {
  if (!liveText) return;
  $('livetext').textContent = liveText + (honest && honest.on !== edge
    ? 'You paid before this tree arrived: press “Pay again” to add your payment to it.' : 'Your pretended payment is added to a copy of this tree.');
}

/** Adds a payment note to a copy of the tree. `change` is what a cheater does differently. */
function pay(holder, change = {}) {
  const order = { chainId: 56, gate, itemId: 0, holder, salt: random() };
  const paid = { ...note.orderNote({ logicRef, forwarder: FORWARDER, item, order, nonce: random() }), ...change };
  const leaf = note.commitment(paid);
  const tree = new note.TreeEdge(edge.count, edge.left, [leaf, random()]); // the second note is the change
  return { order, leaf, on: edge, root: tree.root(), receipt: { salt: order.salt, nonce: paid.nonce, ...tree.path(leaf) } };
}
const check = (p, holder = p.order.holder, used = false) => note.checkReceipt({
  logicRef, forwarder: FORWARDER, item, order: { ...p.order, holder }, receipt: p.receipt, isRoot: (r) => r === p.root, isUsed: () => used,
});

const attempts = {
  valid: () => [honest, check(honest), `The pass goes to ${short(honest.order.holder)}. The contract knows that the shop got 5 USDT for this pass. It does not know who paid.`],
  wallet: () => [honest, check(honest, stranger), `Your receipt is made for ${short(honest.order.holder)}. A thief showed it with ${short(stranger)}. For that wallet the contract finds no payment.`],
  price: () => cheat({ quantity: 499n * 10n ** 16n }, 'The contract puts the listed price into the note it rebuilds. A smaller payment is another note.'),
  self: () => cheat({ valueRef: random(), nkCommitment: random() }, "The contract uses the shop's keys. A note that pays you is another note."),
  withdraw: () => cheat({ isEphemeral: true }, 'A withdrawal leaves a commitment too, marked as such. The contract only accepts money the shop can spend.'),
  twice: () => [honest, check(honest, undefined, true), 'The payment is in the tree, so the halves fit. But the contract remembers every note that has given a pass, and this one has.'],
};
function cheat(change, why) {
  const p = pay(honest.order.holder, change);
  return [p, check(p), why];
}

let asked = 0;
/** Headline + banner for one answer: plain only once a node has confirmed it. */
function mark(status, state) {
  $('verdict').textContent = verdictText(status, state);
  $('verdict').className = state !== 'confirmed' ? 'local' : status === 'Valid' ? 'good' : 'bad';
  const banner = bannerText(state);
  $('banner').textContent = banner;
  $('banner').hidden = !banner;
}
function show(name) {
  const [p, result, why] = attempts[name]();
  mark(result.status, 'local');
  ask(name, p, result);
  $('why').textContent = why;
  for (const b of document.querySelectorAll('[data-try]')) b.setAttribute('aria-pressed', String(b.dataset.try === name));
  // A used receipt still fits. It is shut out by the contract's list of used notes, and the label says so.
  draw(result.root, p.root, result.root === p.root ? 0 : 26, result.status === 'AlreadyUsed' ? 'Your receipt, already used' : undefined);
  const rows = {
    'Pass holder': p.order.holder, 'Secret salt': p.receipt.salt, 'Note the contract rebuilds': result.commitment, 'Note that was paid': p.leaf,
    'Root it leads to': result.root, 'Root of the tree': p.root,
  };
  $('numbers').replaceChildren(...Object.entries(rows).flatMap(([k, v]) => [el('dt', k), el('dd', v)]));
}
/** The page has answered with its own arithmetic. Now a BNB Chain node runs the contract itself on the same receipt. */
async function ask(name, p, result) {
  const mine = ++asked;
  const say = (text, state) => mine === asked && Object.assign($('node'), { textContent: text, className: `small ${state}` });
  say('Asking a BNB Chain node to run the contract…', '');
  const params = gateCall({
    gate, code: FORK_RUN.gateCode, item, order: name === 'wallet' ? { ...p.order, holder: stranger } : p.order,
    receipt: p.receipt, root: p.root, used: name === 'twice' ? p.leaf : undefined,
  });
  for (const url of RPC) {
    let answer;
    try { answer = readAnswer(await request(url, 'eth_call', params)); } catch { continue; }
    if (answer.status === result.status && answer.commitment === result.commitment) {
      if (mine === asked) mark(result.status, 'confirmed');
      return say(`A BNB Chain node just ran the Tallygate contract on this receipt, with AnomaPay's live contracts. Its answer: ${answer.status}.`, 'done');
    }
    if (answer.status === 'AnomaPayPaused' || answer.status === 'LogicDenied') {
      if (mine === asked) mark(result.status, 'differs');
      return say(`A BNB Chain node ran the contract. AnomaPay is stopped right now, so the real gate is shut: ${answer.status}.`, 'done');
    }
    if (mine === asked) mark(result.status, 'differs');
    return say(`The contract on a BNB Chain node disagrees with this page: ${answer.status}.`, 'differs');
  }
  if (mine === asked) mark(result.status, 'silent');
  say('No BNB Chain node answered, so only this page has checked the receipt.', 'silent');
}
const el = (tag, text) => Object.assign(document.createElement(tag), { textContent: text });

// ---- The stick: both halves are cut from the first bytes of a root, so equal roots fit. ----
const NS = 'http://www.w3.org/2000/svg';
const cut = (root) => note.bytes(root).subarray(0, 14).reduce((d, b, i) => {
  const x = 44 + i * 40;
  return `${d} L${x} 95 L${x + 10} ${95 + (b / 255 - 0.5) * 54} L${x + 20} 95`;
}, 'M8 95') + ' L632 95';
function draw(mine, theirs, gap, label = 'Your receipt') {
  const half = (root, side, fill, words, y, ink) => {
    const g = document.createElementNS(NS, 'g');
    const path = document.createElementNS(NS, 'path');
    path.setAttribute('d', `${cut(root)} L632 ${side < 0 ? 28 : 162} Q632 ${side < 0 ? 20 : 170} 624 ${side < 0 ? 20 : 170} L16 ${side < 0 ? 20 : 170} Q8 ${side < 0 ? 20 : 170} 8 ${side < 0 ? 28 : 162} Z`);
    path.setAttribute('fill', fill);
    const text = document.createElementNS(NS, 'text');
    for (const [k, v] of Object.entries({ x: 24, y, fill: ink, 'font-size': 19, 'font-weight': 600 })) text.setAttribute(k, v);
    text.textContent = words;
    g.append(path, text);
    g.style.transform = `translateY(${side * gap}px)`;
    return g;
  };
  $('stick').querySelectorAll('g').forEach((g) => g.remove());
  $('stick').append(half(mine, -1, '#c98b3c', label, 47, '#2b1b06'), half(theirs, 1, '#204b46', "AnomaPay's tree", 156, '#fff'));
}

/** Editing the holder after a result must not leave the old answer standing for the new address. */
function invalidate() {
  if (!honest || $('holder').value.trim().toLowerCase() === honest.order.holder) return;
  asked++; // a node answer for the old address must not revive the result
  honest = undefined;
  showLive();
  $('verdict').textContent = STALE_VERDICT;
  $('verdict').className = 'local';
  $('banner').textContent = STALE_BANNER;
  $('banner').hidden = false;
  $('node').textContent = '';
  $('why').textContent = 'When the two halves fit, the gate opens. Once.';
  $('cheats').hidden = $('seen').hidden = $('details').hidden = true;
  for (const b of document.querySelectorAll('[data-try]')) b.setAttribute('aria-pressed', 'false');
  $('pay').textContent = 'Pay privately';
  draw(random(), random(), 14);
}
$('holder').addEventListener('input', invalidate);

const help = $('holderhelp').textContent;
const WRONG = {
  form: 'An address is 0x and 40 characters, 0-9 and a-f.',
  zero: 'That is the zero address: nobody holds it.',
  checksum: 'A character or a capital is wrong: the address fails its checksum. Copy it again.',
};
$('holder').value = random(20);
$('pay').addEventListener('click', () => {
  const typed = $('holder').value.trim();
  const problem = note.addressProblem(typed); // before lower-casing: the capitals are a checksum
  $('holder').setAttribute('aria-invalid', String(Boolean(problem)));
  $('holderhelp').textContent = WRONG[problem] ?? help;
  if (problem) return $('holder').focus();
  const holder = typed.toLowerCase();
  honest = pay(holder);
  showLive();
  $('seenholder').textContent = short(holder);
  $('seennote').textContent = short(honest.leaf);
  $('cheats').hidden = $('seen').hidden = $('details').hidden = false;
  $('pay').textContent = 'Pay again';
  show('valid');
  $('verdict').scrollIntoView({ block: 'center', behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' });
});
$('cheats').addEventListener('click', (e) => {
  if (!e.target.dataset.try) return;
  show(e.target.dataset.try);
  // On a phone the answer can be above the screen.
  if ($('stick').getBoundingClientRect().top < 0) $('stick').scrollIntoView({ block: 'start', behavior: 'instant' });
});
draw(random(), random(), 14);

// ---- The recorded runs ----
const gas = (n) => `${Number(n).toLocaleString('en')} gas`;
const run = REAL_PROOF_RUN ?? FORK_RUN;
$('runs').replaceChildren(...[
  ['Deposit 20 USDT through Permit2', gas(run.gas.deposit)],
  ['Pay the shop 5 USDT in private, sent by a relayer. No token moved on the chain', gas(run.gas.payment)],
  ['Give the pass to a wallet that never held the money, sent by the relayer', gas(run.gas.claim)],
].map(([a, b]) => { const tr = document.createElement('tr'); tr.append(el('td', a), el('td', b)); return tr; }));
const again = note.checkReceipt({
  logicRef: run.logicRef, forwarder: run.forwarder, item: run.item, order: run.order, receipt: run.receipt, isRoot: (r) => r === run.root, isUsed: () => false,
});
$('proof').textContent = (REAL_PROOF_RUN
  ? 'Every AnomaPay transaction carried a real Groth16 proof that we made with the public circuits, and the RISC Zero verifier AnomaPay uses accepted it. '
  : "One part was replaced: the check of the zero-knowledge proof accepts everything in this run. AnomaPay's tree, nullifiers, balance check, token forwarder, Permit2 and USDT were the real contracts. "
    + (run.proof.startsWith('circuit') ? "Every transaction also passed the rules of AnomaPay's published circuits, run without making a proof. " : '')
    + 'The repository has a workflow that makes real proofs; it has not run yet. ')
  + (again.status === 'Valid' ? `This page has just checked the receipt of that run again: it leads to root ${short(again.root)}.` : 'The recorded receipt does not check out in this page.');
