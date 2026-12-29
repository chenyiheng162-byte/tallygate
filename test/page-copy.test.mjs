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

test('a payment made before the live tree arrived is not said to be added to it', async () => {
  const app = await readFile(new URL('../web/app.js', import.meta.url), 'utf8');
  assert.match(app, /\(honest && honest\.on !== edge\s+\? 'You paid before this tree arrived: press “Pay again” [^']*' : 'Your pretended payment is added to a copy of this tree\.'\)/);
  // The line is written again after a new payment and after the address changes, so it does not outlive its receipt.
  assert.match(app, /honest = pay\(holder\);\s+showLive\(\);/);
  assert.match(app, /honest = undefined;\s+showLive\(\);/);
});
