// The note, tree and receipt arithmetic of Tallygate. No network, no keys. Works in Node and in a browser.
import { sha256 } from '@noble/hashes/sha2.js';
import { keccak_256 } from '@noble/hashes/sha3.js';
import { secp256k1 } from '@noble/curves/secp256k1.js';

const te = new TextEncoder();
export const ORDER_DOMAIN = '0xc0dba81b8814c29fd31d02e60985e4a07667c8841de8cb5465d5ea4409a55745';

export const hex = (b) => '0x' + Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
export function bytes(h, length) {
  if (typeof h !== 'string' || !/^0x([0-9a-f]{2})*$/i.test(h)) throw new Error('not hex: ' + h);
  const out = Uint8Array.from(h.slice(2).match(/../g) ?? [], (x) => parseInt(x, 16));
  if (length !== undefined && out.length !== length) throw new Error(`expected ${length} bytes, got ${out.length}`);
  return out;
}
/**
 * Why a typed address cannot take a pass or be a gate: 'form', 'zero', 'checksum', or '' when it can.
 * The capitals of a mixed-case address are its EIP-55 checksum. A mistyped holder would get the pass while the
 * buyer's money is already with the shop, so both the page and bind-order stop on a failed one.
 */
export function addressProblem(address) {
  if (!/^0x[0-9a-f]{40}$/i.test(address ?? '')) return 'form';
  const body = address.slice(2);
  if (/^0{40}$/.test(body)) return 'zero';
  if (body === body.toLowerCase() || body === body.toUpperCase()) return ''; // carries no checksum
  const hash = hex(keccak_256(te.encode(body.toLowerCase()))).slice(2);
  const ok = [...body].every((c, i) => c === (parseInt(hash[i], 16) >= 8 ? c.toUpperCase() : c.toLowerCase()));
  return ok ? '' : 'checksum';
}
export function uint(value, length) {
  let v = BigInt(value);
  if (v < 0n || v >= 1n << BigInt(8 * length)) throw new Error(`does not fit in ${length} bytes: ${value}`);
  const out = new Uint8Array(length);
  for (let i = length - 1; i >= 0; i--, v >>= 8n) out[i] = Number(v & 255n);
  return out;
}
const cat = (...parts) => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) out.set(p, at), (at += p.length);
  return out;
};
const b32 = (h) => bytes(h, 32);
const h = (...parts) => hex(sha256(cat(...parts)));
export const hashBytes = (b) => h(b);
export const hashTwo = (a, b) => h(b32(a), b32(b));

export const EMPTY_LEAF = h(te.encode('EMPTY'));

export const labelRef = (forwarder, token) => h(bytes(forwarder, 20), bytes(token, 20));

export function commitment(n) {
  const rcm = sha256(cat(te.encode('RISC0_ExpandSeed'), Uint8Array.of(1), b32(n.randSeed), b32(n.nonce)));
  return h(
    b32(n.logicRef), b32(n.labelRef), uint(n.quantity, 16), b32(n.valueRef),
    Uint8Array.of(n.isEphemeral ? 1 : 0), b32(n.nonce), b32(n.nkCommitment), rcm,
  );
}

export function nullifier(n, nullifierKey) {
  const nk = b32(nullifierKey);
  if (h(nk) !== n.nkCommitment.toLowerCase()) throw new Error('the nullifier key does not belong to this note');
  const psi = sha256(cat(te.encode('RISC0_ExpandSeed'), Uint8Array.of(0), b32(n.randSeed), b32(n.nonce)));
  return h(nk, b32(n.nonce), psi, b32(commitment(n)));
}

export const createdNonce = (index, nullifiers) =>
  h(te.encode('ARM_NONCE_DERIVATION'), uint(index, 4), sha256(cat(...nullifiers.map(b32))));

/** What a listing needs from a Pay Address: 33 authority + 33 discovery + 33 encryption + 32 nullifier + 4 CRC. */
export function sellerKeys(payAddressBytes) {
  if (payAddressBytes.length !== 135) throw new Error('a Pay Address holds 135 bytes');
  const body = payAddressBytes.subarray(0, 131);
  if (crc32(body) !== new DataView(payAddressBytes.buffer, payAddressBytes.byteOffset + 131, 4).getUint32(0)) {
    throw new Error('the Pay Address checksum is wrong');
  }
  const authority = secp256k1.Point.fromHex(hex(body.subarray(0, 33)).slice(2)).toBytes(false);
  return { valueRef: h(authority, body.subarray(66, 99)), nkCommitment: hex(body.subarray(99, 131)) };
}

export function crc32(data) {
  let c = 0xffffffff;
  for (const x of data) {
    c ^= x;
    for (let i = 0; i < 8; i++) c = (c >>> 1) ^ (c & 1 ? 0xedb88320 : 0);
  }
  return (c ^ 0xffffffff) >>> 0;
}

/** The seed that ties a payment note to an order. Same as `Tallygate.orderSeed`. */
export const orderSeed = ({ chainId, gate, itemId, holder, salt }) =>
  h(b32(ORDER_DOMAIN), uint(chainId, 32), uint(gate, 32), uint(itemId, 32), uint(holder, 32), b32(salt));

/** The note that pays for an order. `nonce` comes from the payment. */
export const orderNote = ({ logicRef, forwarder, item, order, nonce }) => ({
  logicRef,
  labelRef: labelRef(forwarder, item.token),
  quantity: BigInt(item.price),
  valueRef: item.valueRef,
  isEphemeral: false,
  nonce,
  nkCommitment: item.nkCommitment,
  randSeed: orderSeed(order),
});

export const depthAt = (count) => (count === 0 ? 0 : 32 - Math.clz32(count));

/**
 * The adapter stores only the left edge of its tree. Read that edge just before the payment, add the leaves the
 * payment block created, and the path of a new leaf follows without downloading the other notes.
 */
export class TreeEdge {
  constructor(count, leftSiblings, leaves = []) {
    if (leftSiblings.length !== depthAt(count)) throw new Error('the tree edge does not fit the note count');
    this.base = count;
    this.left = leftSiblings;
    this.leaves = leaves;
    this.empty = [EMPTY_LEAF];
    while (this.empty.length <= this.depth) this.empty.push(hashTwo(this.empty.at(-1), this.empty.at(-1)));
  }
  get count() { return this.base + this.leaves.length; }
  get depth() { return depthAt(this.count); }
  node(level, index) {
    const size = 2 ** level;
    if (index * size >= this.count) return this.empty[level];
    if ((index + 1) * size <= this.base) return this.left[level];
    if (level === 0) return this.leaves[index - this.base];
    return hashTwo(this.node(level - 1, 2 * index), this.node(level - 1, 2 * index + 1));
  }
  root() { return this.node(this.depth, 0); }
  path(leaf) {
    const at = this.leaves.indexOf(leaf);
    if (at < 0) throw new Error('this note is not among the new leaves');
    const leafIndex = this.base + at;
    const siblings = [];
    for (let level = 0, i = leafIndex; level < this.depth; level++, i = Math.floor(i / 2)) siblings.push(this.node(level, i ^ 1));
    return { leafIndex, siblings };
  }
}

export function rootOf(leaf, leafIndex, siblings) {
  let node = leaf;
  let i = BigInt(leafIndex);
  for (const s of siblings) {
    node = i & 1n ? hashTwo(s, node) : hashTwo(node, s);
    i >>= 1n;
  }
  return node;
}

/** What `Tallygate.check` answers while AnomaPay runs normally. `isRoot` and `isUsed` say what the chain knows. */
export function checkReceipt({ logicRef, forwarder, item, order, receipt, isRoot, isUsed }) {
  const cm = commitment(orderNote({ logicRef, forwarder, item, order: { ...order, salt: receipt.salt }, nonce: receipt.nonce }));
  const root = rootOf(cm, receipt.leafIndex, receipt.siblings);
  return { status: !isRoot(root) ? 'NotInPool' : isUsed(cm) ? 'AlreadyUsed' : 'Valid', commitment: cm, root };
}
