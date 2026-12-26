import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const page = await readFile(new URL('../web/index.html', import.meta.url), 'utf8');
const readme = await readFile(new URL('../README.md', import.meta.url), 'utf8');

test('the first screen states the limits before the demo', () => {
  const boundary = page.indexOf('class="boundary"');
  assert.ok(boundary > 0 && boundary < page.indexOf('id="pay"'), 'boundary line is above the pay button');
  const line = page.slice(boundary, page.indexOf('</p>', boundary));
  assert.match(line, /pass holder is public/);
  assert.match(line, /relayer/);
  assert.match(line, /app cannot choose the seed/);
  assert.match(line, /SDK-based client/);
});

test('What ran says the fork verifier was replaced and links the README table', () => {
  const ran = page.slice(page.indexOf('id="ran"'), page.indexOf('id="how"'));
  assert.match(ran, /verifier was swapped for one that accepts any proof/);
  assert.match(ran, /real Groth16 proofs were checked separately/);
  assert.match(ran, /blob\/main\/README\.md#what-ran/);
  assert.match(readme, /^## What ran$/m, 'the linked anchor exists in the README');
  assert.match(readme, /The RISC Zero verifier accepts any proof/);
});
