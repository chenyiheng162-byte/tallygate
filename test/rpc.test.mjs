import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { DEFAULT_BSC_RPC, FALLBACK_BSC_RPC, bscRpc } from '../src/rpc.js';

test('the default BSC node is the archive-capable https node, not binance.org', () => {
  assert.equal(DEFAULT_BSC_RPC, 'https://bsc-rpc.publicnode.com');
  assert.ok(DEFAULT_BSC_RPC.startsWith('https://'));
  assert.ok(!DEFAULT_BSC_RPC.includes('binance.org'));
  assert.ok(FALLBACK_BSC_RPC.startsWith('https://') && !FALLBACK_BSC_RPC.includes('binance.org'));
});

test('BSC_RPC still overrides the default', () => {
  assert.equal(bscRpc({}), DEFAULT_BSC_RPC);
  assert.equal(bscRpc({ BSC_RPC: 'https://example.invalid' }), 'https://example.invalid');
  assert.equal(bscRpc({ BSC_RPC: '' }), DEFAULT_BSC_RPC);
});

test('no script or config hard-codes the old default', async () => {
  for (const f of ['scripts/check-live.mjs', 'hardhat.config.ts', 'web/app.js']) {
    const text = await readFile(new URL('../' + f, import.meta.url), 'utf8');
    assert.ok(!text.includes('bsc-dataseed.binance.org'), f);
    assert.match(text, /rpc\.js/, f);
  }
});
