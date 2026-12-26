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
