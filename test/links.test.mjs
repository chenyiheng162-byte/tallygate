import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { missingPaths, repoPaths } from './links.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));

test('every GitHub blob/tree path linked from the page and README exists', async () => {
  for (const file of ['web/index.html', 'README.md']) {
    const text = await readFile(join(root, file), 'utf8');
    assert.deepEqual(missingPaths(text, (p) => existsSync(join(root, p))), [], file);
  }
  const page = await readFile(join(root, 'web/index.html'), 'utf8');
  assert.ok(repoPaths(page).includes('contracts/Tallygate.sol'));
  assert.ok(repoPaths(page).includes('README.md'), 'the #what-ran anchor link is checked too');
});

test('a link to a renamed file is caught (negative case)', () => {
  const text = 'see https://github.com/chenyiheng162-byte/tallygate/blob/main/contracts/Gone.sol and '
    + 'https://github.com/chenyiheng162-byte/tallygate/tree/main/src#readme';
  assert.deepEqual(repoPaths(text), ['contracts/Gone.sol', 'src']);
  assert.deepEqual(missingPaths(text, (p) => p === 'src'), ['contracts/Gone.sol']);
  assert.deepEqual(repoPaths('https://github.com/anoma/arm-risc0/blob/main/x.rs'), [], 'other repos are not ours to check');
});
