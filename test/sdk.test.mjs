// The arithmetic in src/note.js against AnomaPay's official SDK (Rust compiled to WebAssembly).
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import * as sdk from '@anomaorg/anoma-app-sdk';
import * as arm from '@anomaorg/arm-bindings';
import { base58 } from '@scure/base';
import * as note from '../src/note.js';
import { bindToOrder, FORWARDER, USDT } from '../src/anomapay.js';

const LOGIC = '0xbcab4a348e091a47923a602d09d79077ff8a31f227355c9acdf628b6900db9f3'; // getLogicRef() on BNB Chain
const PRICE = 5n * 10n ** 18n;
const order = { chainId: 56, gate: '0x' + '11'.repeat(20), itemId: 3n, holder: '0x' + '22'.repeat(20), salt: '0x' + '33'.repeat(32) };
const h = (digest) => { const x = digest.toHex(); return (x.startsWith('0x') ? x : '0x' + x).toLowerCase(); };
let keyring, logic;

before(async () => {
  // The SDK loads its WebAssembly with fetch(file:...), which Node does not support, so answer that one request.
  const { fetch } = globalThis;
  globalThis.fetch = async (url, init) => (String(url).startsWith('file:')
    ? new Response(await readFile(new URL(url)), { headers: { 'content-type': 'application/wasm' } }) : fetch(url, init));
  logic = await sdk.TransferLogic.init(LOGIC.slice(2));
  globalThis.fetch = fetch;
  keyring = sdk.createUserKeyringFromIkm(new Uint8Array(32).fill(7), 'tallygate-test');
});

const toShop = () => logic.createTransferResource({
  forwarderAddress: FORWARDER, quantity: PRICE, receiverPublicKeys: sdk.extractUserPublicKeys(keyring), token: USDT,
});
const b64 = (s) => note.hex(Uint8Array.from(atob(s), (c) => c.charCodeAt(0)));

test('a listing reads the same keys from a Pay Address as the SDK', () => {
  const keys = note.sellerKeys(base58.decode(sdk.getPayAddressFromKeyring(keyring)));
  const encoded = toShop().encode();
  assert.equal(keys.valueRef, b64(encoded.valueRef));
  assert.equal(keys.nkCommitment, b64(encoded.nkCommitment));
  assert.equal(note.labelRef(FORWARDER, USDT), b64(encoded.labelRef));
});

test('a note bound to an order has the commitment the SDK computes', () => {
  const keys = note.sellerKeys(base58.decode(sdk.getPayAddressFromKeyring(keyring)));
  const nullifiers = ['0x' + '44'.repeat(32), '0x' + '55'.repeat(32)];
  const nonce = arm.deriveNonceFromNullifiers(1, nullifiers.map((x) => arm.Digest.fromHex(x.slice(2))));
  assert.equal(note.createdNonce(1, nullifiers), h(nonce));
  const bound = bindToOrder(arm.Resource, toShop(), note.orderSeed(order)).withNonce(nonce);
  const mine = note.orderNote({ logicRef: LOGIC, forwarder: FORWARDER, item: { token: USDT, price: PRICE, ...keys }, order, nonce: h(nonce) });
  assert.equal(note.commitment(mine), h(bound.commitment()));
});

test('nullifiers match the SDK', () => {
  const nk = '0x' + '66'.repeat(32);
  const key = new arm.NullifierKey(note.bytes(nk));
  const r = logic.createBurnResource({ forwarderAddress: FORWARDER, nullifierKey: key, quantity: 7n, receiverAddress: order.holder, token: USDT });
  const e = r.encode();
  const n = {
    logicRef: LOGIC, labelRef: b64(e.labelRef), quantity: 7n, valueRef: b64(e.valueRef), isEphemeral: true,
    nonce: b64(e.nonce), nkCommitment: b64(e.nkCommitment), randSeed: b64(e.randSeed),
  };
  assert.equal(note.nullifier(n, nk), h(r.nullifier(key)));
});
