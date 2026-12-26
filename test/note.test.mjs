import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { keccak256, toFunctionSelector, toHex } from 'viem';
import * as note from '../src/note.js';
import { adapterAbi } from '../src/anomapay.js';

const leaf = (i) => note.hashBytes(note.uint(i, 32));
const full = (leaves) => {
  let layer = [...leaves];
  while (layer.length < 2 ** note.depthAt(leaves.length)) layer.push(note.EMPTY_LEAF);
  const layers = [layer];
  while (layer.length > 1) layers.push((layer = layer.flatMap((x, i) => (i % 2 ? [] : [note.hashTwo(x, layer[i + 1])]))));
  return layers;
};
/** The left edge as the contract stores it: only levels with a one bit in the count are meaningful. */
const edgeAt = (leaves, n) => {
  const layers = full(leaves.slice(0, n));
  return Array.from({ length: note.depthAt(n) }, (_, l) => ((n >> l) & 1 ? layers[l][(n >> l) - 1] : '0x' + 'ee'.repeat(32)));
};

test('the tree edge gives the root and paths of the whole tree', () => {
  for (let count = 1; count <= 18; count++) {
    const leaves = Array.from({ length: count }, (_, i) => leaf(i));
    const root = full(leaves).at(-1)[0];
    for (let read = 0; read <= count; read++) {
      const tree = new note.TreeEdge(read, edgeAt(leaves, read), leaves.slice(read));
      assert.equal(tree.root(), root, `${read} of ${count}`);
      for (let i = read; i < count; i++) {
        const { leafIndex, siblings } = tree.path(leaves[i]);
        assert.equal(leafIndex, i);
        assert.equal(note.rootOf(leaves[i], leafIndex, siblings), root);
      }
    }
  }
});

test('every field of an order changes the seed', () => {
  const order = { chainId: 56, gate: '0x' + '11'.repeat(20), itemId: 1, holder: '0x' + '22'.repeat(20), salt: '0x' + '33'.repeat(32) };
  const seeds = [order, { ...order, chainId: 97 }, { ...order, gate: order.holder }, { ...order, itemId: 2 }, { ...order, holder: order.gate },
    { ...order, salt: '0x' + '34'.repeat(32) }].map(note.orderSeed);
  assert.equal(new Set(seeds).size, seeds.length);
});

test('bad input is refused', () => {
  assert.throws(() => note.bytes('0x123'), /not hex/);
  assert.throws(() => note.bytes('0x12', 32), /32 bytes/);
  assert.throws(() => note.uint(2n ** 128n, 16), /fit/);
  assert.throws(() => note.uint(-1, 16), /fit/);
  assert.throws(() => note.sellerKeys(new Uint8Array(134)), /135/);
  assert.throws(() => note.sellerKeys(new Uint8Array(135).fill(2)), /checksum/);
  assert.throws(() => new note.TreeEdge(3, []), /edge/);
});

// The page sends these as raw hex. A wrong one does not break it loudly: it says the node did not answer.
const source = (path) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');

test("the page's selectors are the adapter's functions", () => {
  const written = source('web/app.js').match(/const SELECTORS = \[([^\]]*)\]/)[1].match(/0x[0-9a-f]{8}/g);
  const names = ['commitmentCount', 'commitmentTreeLeftSiblings', 'latestCommitmentTreeRoot'];
  assert.deepEqual(written, names.map((name) => toFunctionSelector(adapterAbi.find((f) => f.name === name))));
});

test('the hand-written selector and order domain match the contract', () => {
  assert.equal(
    source('src/live.js').match(/const CHECK = '(0x[0-9a-f]{8})'/)[1],
    toFunctionSelector('check(uint256,address,(bytes32,bytes32,uint256,bytes32[]))'),
  );
  assert.equal(note.ORDER_DOMAIN, keccak256(toHex('Tallygate order v1')));
});
