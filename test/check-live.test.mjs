// check:live against a stand-in node on this machine: a node that fails must not read as the contract refusing.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createServer } from 'node:http';

async function run(t, ethCall) {
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => (body += chunk));
    req.on('end', () => {
      const { id, method, params } = JSON.parse(body);
      const answer = method === 'eth_call' ? ethCall(params) : { result: method === 'eth_chainId' ? '0x38' : '0x1' };
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ jsonrpc: '2.0', id, ...answer }));
    });
  });
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  t.after(() => server.close());
  const env = { ...process.env, BSC_RPC: `http://127.0.0.1:${server.address().port}`, NO_PROXY: '127.0.0.1' };
  return new Promise((done) => {
    execFile(process.execPath, ['scripts/check-live.mjs'], { env }, (error, stdout) => done({ code: error?.code ?? 0, stdout }));
  });
}

test('a node that does not answer is not reported as a refusal', async (t) => {
  const { code, stdout } = await run(t, () => ({ error: { code: -32005, message: 'limit exceeded' } }));
  assert.equal(code, 1);
  assert.match(stdout, /deposit 1 as recorded: the node did not answer/);
  assert.doesNotMatch(stdout, /refused/);
});

test('a revert from the contract is reported as a refusal', async (t) => {
  const revert = { error: { code: 3, message: 'execution reverted', data: '0x439cc0cd' } };
  const { code, stdout } = await run(t, () => revert);
  assert.equal(code, 1); // the recorded deposit has to be accepted
  assert.match(stdout, /deposit 1 as recorded: refused: 0x439cc0cd/);
});

test('a revert that carries no data is still a refusal, not a silent node', async (t) => {
  for (const code of [3, -32000]) {
    const { stdout } = await run(t, () => ({ error: { code, message: 'execution reverted' } }));
    assert.match(stdout, /deposit 1 as recorded: refused without a reason/);
  }
});

test('an unusable node gets one line, without the stack trace or the URL', async () => {
  const env = { ...process.env, BSC_RPC: 'not-a-url?key=hidden' };
  const { code, stderr } = await new Promise((done) => {
    execFile(process.execPath, ['scripts/check-live.mjs'], { env }, (error, stdout, stderr) => done({ code: error?.code ?? 0, stderr }));
  });
  assert.equal(code, 1);
  assert.match(stderr, /^the node did not answer: .*Check BSC_RPC/);
  assert.equal(stderr.trim().split('\n').length, 1);
  assert.doesNotMatch(stderr, /hidden/);
});
