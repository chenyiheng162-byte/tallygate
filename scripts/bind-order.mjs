#!/usr/bin/env node
// The buyer's first step, offline: turn an order into the seed a payment note must carry.
//   node scripts/bind-order.mjs --gate 0x… --item 0 --holder 0x… [--salt 0x…] [--chain 56]
// It signs nothing, sends nothing and connects no wallet. AnomaPay's app cannot choose the
// seed today, so the seed printed here has to go into a payment built with AnomaPay's SDK
// (bindToOrder in src/anomapay.js); the steps below say how. Keep the salt secret: with it,
// anybody can show the receipt (the pass still goes to the holder named here).
import { randomBytes } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { keccak_256 } from '@noble/hashes/sha3.js';
import { hex, orderSeed } from '../src/note.js';

const ADDRESS = /^0x[0-9a-f]{40}$/i;
const SALT = /^0x[0-9a-f]{64}$/i;

// EIP-55: the capitals of a mixed-case address are a checksum. A mistyped holder would get the pass
// while the buyer's money is already with the shop, so a failed checksum stops here.
function checksumOk(address) {
  const body = address.slice(2);
  if (body === body.toLowerCase() || body === body.toUpperCase()) return true; // carries no checksum
  const hash = hex(keccak_256(new TextEncoder().encode(body.toLowerCase()))).slice(2);
  return [...body].every((c, i) => c === (parseInt(hash[i], 16) >= 8 ? c.toUpperCase() : c.toLowerCase()));
}

export function planOrder({ chainId = 56, gate, itemId, holder, salt } = {}) {
  if (!ADDRESS.test(gate ?? '')) throw new Error('--gate must be the Tallygate contract address (0x + 40 hex)');
  if (!ADDRESS.test(holder ?? '')) throw new Error('--holder must be the wallet that gets the pass (0x + 40 hex)');
  for (const [flag, address] of [['--gate', gate], ['--holder', holder]]) {
    if (!checksumOk(address)) throw new Error(`${flag} fails the address checksum: a character or a capital is wrong. Copy it again`);
  }
  if (!/^\d+$/.test(String(itemId ?? ''))) throw new Error('--item must be the item id the shop listed (a whole number)');
  if (salt !== undefined && !SALT.test(salt)) throw new Error('--salt must be 32 bytes (0x + 64 hex)');
  if (!Number.isSafeInteger(Number(chainId)) || Number(chainId) <= 0) throw new Error('--chain must be a chain id (56 for BNB Smart Chain)');
  const order = {
    chainId: Number(chainId), gate: gate.toLowerCase(), itemId: String(itemId),
    holder: holder.toLowerCase(), salt: (salt ?? hex(randomBytes(32))).toLowerCase(),
  };
  return { order, seed: orderSeed(order) };
}

export function steps({ order, seed }) {
  return [
    `seed (randSeed for the payment note): ${seed}`,
    `salt (keep secret, needed to claim):  ${order.salt}`,
    '',
    'Next, in a client built on AnomaPay\'s SDK (the official app cannot choose the seed):',
    '  1. Read the tree edge just before paying: commitmentCount() and commitmentTreeLeftSiblings()',
    '     on the adapter, so TreeEdge can build your Merkle path afterwards.',
    '  2. Build the transfer as usual, then bind it to this order before the nonce is set:',
    `       const bound = bindToOrder(Resource, paid, '${seed}');`,
    '  3. Let a relayer send the payment. If your own account sends it, the claim names the',
    '     note and the chain shows who sent it, so the payer is no longer hidden.',
    '  4. Claim with gate.claim(itemId, holder, receipt), or show the receipt to the shop.',
    '',
    'Wrong seed, wrong holder or wrong item: the shop still gets the money and the gate',
    'stays shut; only the shop can refund. Check the seed above against your order first.',
    'This script did not sign, send or connect anything.',
  ].join('\n');
}

export function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const m = argv[i].match(/^--(gate|item|holder|salt|chain)(?:=(.*))?$/);
    if (!m) throw new Error(`unknown argument: ${argv[i]} (want --gate, --item, --holder, --salt, --chain)`);
    const value = m[2] ?? argv[++i];
    // Without this, a bare "--salt" or "--chain" would quietly fall back to a new salt or chain 56.
    if (value === undefined || value === '' || value.startsWith('--')) throw new Error(`--${m[1]} needs a value`);
    out[{ gate: 'gate', item: 'itemId', holder: 'holder', salt: 'salt', chain: 'chainId' }[m[1]]] = value;
  }
  return out;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    console.log(steps(planOrder(parseArgs(process.argv.slice(2)))));
  } catch (e) {
    console.error(e.message);
    console.error('usage: node scripts/bind-order.mjs --gate 0x… --item 0 --holder 0x… [--salt 0x…] [--chain 56]');
    process.exitCode = 2;
  }
}
