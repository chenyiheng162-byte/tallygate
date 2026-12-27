import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { orderSeed } from '../src/note.js';
import { parseArgs, planOrder, steps } from '../scripts/bind-order.mjs';

const gate = '0x' + '11'.repeat(20);
const holder = '0x' + '22'.repeat(20);
const salt = '0x' + '33'.repeat(32);

test('the planned seed is the order seed the contract expects', () => {
  const plan = planOrder({ gate, itemId: '3', holder, salt });
  assert.equal(plan.seed, orderSeed({ chainId: 56, gate, itemId: 3, holder, salt }));
  assert.match(steps(plan), /bindToOrder\(Resource, paid, '0x[0-9a-f]{64}'\)/);
  assert.match(steps(plan), /relayer/);
  assert.match(steps(plan), /did not sign, send or connect/);
});

test('a fresh salt is made when none is given, and bad input is refused', () => {
  const a = planOrder({ gate, itemId: 0, holder });
  const b = planOrder({ gate, itemId: 0, holder });
  assert.match(a.order.salt, /^0x[0-9a-f]{64}$/);
  assert.notEqual(a.order.salt, b.order.salt);
  assert.throws(() => planOrder({ gate: '0x12', itemId: 0, holder }), /--gate/);
  assert.throws(() => planOrder({ gate, itemId: 0, holder: 'nope' }), /--holder/);
  assert.throws(() => planOrder({ gate, itemId: -1, holder }), /--item/);
  assert.throws(() => planOrder({ gate, itemId: 0, holder, salt: '0x12' }), /--salt/);
  assert.throws(() => parseArgs(['--send']), /unknown argument/);
});

test('a mistyped checksummed address is refused, and a flag without a value', () => {
  // The first example address of EIP-55, then the same with one capital lowered.
  const good = '0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed';
  const bad = '0x5aaeb6053F3E94C9b9A09f33669435E7Ef1BeAed';
  for (const address of [good, good.toLowerCase(), '0x' + good.slice(2).toUpperCase()]) {
    assert.equal(planOrder({ gate, itemId: 0, holder: address, salt }).order.holder, good.toLowerCase());
  }
  assert.throws(() => planOrder({ gate, itemId: 0, holder: bad }), /--holder fails the address checksum/);
  assert.throws(() => planOrder({ gate: bad, itemId: 0, holder }), /--gate fails the address checksum/);
  assert.throws(() => planOrder({ gate, itemId: 0, holder: '0x' + '00'.repeat(20) }), /--holder is the zero address/);
  assert.throws(() => planOrder({ gate: '0x' + '00'.repeat(20), itemId: 0, holder }), /--gate is the zero address/);
  assert.throws(() => parseArgs(['--salt']), /--salt needs a value/);
  assert.throws(() => parseArgs(['--chain', '--item', '0']), /--chain needs a value/);
  assert.throws(() => parseArgs(['--salt=']), /--salt needs a value/);
});

test('the command line prints the seed and the buyer steps, offline', async () => {
  const { stdout } = await promisify(execFile)(process.execPath,
    ['scripts/bind-order.mjs', '--gate', gate, '--item', '3', '--holder', holder, '--salt', salt],
    { cwd: new URL('..', import.meta.url) });
  assert.ok(stdout.includes(orderSeed({ chainId: 56, gate, itemId: 3, holder, salt })));
  assert.match(stdout, /official app cannot choose the seed/);
  await assert.rejects(
    promisify(execFile)(process.execPath, ['scripts/bind-order.mjs', '--gate', '0x12'], { cwd: new URL('..', import.meta.url) }),
    /--gate/);
});
