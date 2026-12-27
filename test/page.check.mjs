// Opens the built page in headless Chrome, buys for an address of its own, tries every way to cheat, and checks the screen widths.
// Chrome is found automatically (PATH, usual install spots, Playwright's cache); CHROME=<path> overrides.
// As root, --no-sandbox is added (Chrome refuses to start sandboxed as root). CHROME_NO_SANDBOX=1 forces it.
// SHOTS=<directory for screenshots, optional> node test/page.check.mjs
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, extname, join } from 'node:path';
import { chromeArgs, findChrome } from './chrome.mjs';

const types = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css' };
const server = createServer(async (q, r) => {
  const name = q.url === '/' ? 'index.html' : q.url.slice(1).split('?')[0];
  if (!/^[\w.-]+$/.test(name)) return r.writeHead(404).end();
  const body = await readFile(join('dist', name)).catch(() => null);
  r.writeHead(body ? 200 : 404, { 'content-type': types[extname(name)] ?? 'text/plain' }).end(body);
}).listen(0, '127.0.0.1');
await new Promise((ok) => server.once('listening', ok));
const url = `http://127.0.0.1:${server.address().port}/`;

const onPath = (name) => (process.env.PATH ?? '').split(delimiter).map((d) => join(d, name)).find((f) => existsSync(f)) ?? null;
const { chrome: chromePath, tried } = findChrome({ env: process.env, onPath });
if (!chromePath) throw new Error(`no Chrome/Chromium found; tried ${tried.join(', ')}. Set CHROME=/path/to/chrome.`);
const profile = await mkdtemp(join(tmpdir(), 'tallygate-page-'));
const chrome = spawn(chromePath, chromeArgs(profile, { env: process.env }), { stdio: ['ignore', 'ignore', 'pipe'] });
const closed = new Promise((ok) => chrome.once('close', ok));
try {
  const endpoint = await new Promise((ok, no) => {
    let log = '';
    const fail = (why) => no(new Error(`Chrome (${chromePath}) ${why}. Its stderr:\n${log.slice(-4000) || '(empty)'}`));
    chrome.once('error', (e) => fail(`could not start: ${e.message}`));
    chrome.once('close', (code) => fail(`exited with code ${code} before DevTools was ready`));
    chrome.stderr.on('data', (d) => { log += d; const m = log.match(/ws:\/\/\S+/); if (m) ok(m[0]); });
    setTimeout(() => fail('did not start within 30s'), 30_000).unref();
  });
  const ws = new WebSocket(endpoint);
  await new Promise((ok, no) => { ws.onopen = ok; ws.onerror = no; });
  let id = 0;
  const waiting = new Map();
  const problems = [];
  ws.onmessage = ({ data }) => {
    const m = JSON.parse(data);
    if (m.id) { const w = waiting.get(m.id); waiting.delete(m.id); m.error ? w.no(new Error(m.error.message)) : w.ok(m.result); }
    if (m.method === 'Runtime.exceptionThrown') problems.push(m.params.exceptionDetails.exception?.description ?? m.params.exceptionDetails.text);
  };
  const send = (method, params = {}, sessionId) => new Promise((ok, no) => { waiting.set(++id, { ok, no }); ws.send(JSON.stringify({ id, method, params, sessionId })); });
  const { targetId } = await send('Target.createTarget', { url: 'about:blank' });
  const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true });
  const page = (m, p) => send(m, p, sessionId);
  const js = async (expression) => {
    const r = await page('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description);
    return r.result.value;
  };
  const pause = (ms) => new Promise((ok) => setTimeout(ok, ms));
  const shot = async (name) => process.env.SHOTS && writeFile(join(process.env.SHOTS, name), Buffer.from((await page('Page.captureScreenshot')).data, 'base64'));
  await page('Runtime.enable');
  await page('Page.enable');

  for (const [width, height] of [[375, 812], [390, 844], [1280, 800]]) {
    await page('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: width < 700 });
    await page('Page.navigate', { url });
    for (let i = 0; i < 100 && !(await js("document.getElementById('livetext')?.textContent.match(/same as the contract|did not answer/) ? 1 : 0")); i++) await pause(250);
    const live = await js("document.getElementById('livetext').textContent");
    const inView = (what) => js(`(() => { const r = document.getElementById('${what}').getBoundingClientRect(); return r.top >= 0 && r.bottom <= innerHeight; })()`);
    assert.ok(await inView('pay'), `${width}: the main button is on the first screen`);
    await shot(`${width}-start.png`);
    // A wrong address stops the payment. Then an address of our own, in mixed case, gets the pass.
    const mine = '0x52908400098527886E0F7030069857D2E4169EE7';
    await js("document.getElementById('holder').value = '0x12'; document.getElementById('pay').click()");
    assert.equal(await js("document.getElementById('cheats').hidden"), true, 'a wrong address must not pay');
    for (const [typed, why] of [['0x5aaeb6053F3E94C9b9A09f33669435E7Ef1BeAed', /checksum/], ['0x' + '00'.repeat(20), /zero address/]]) {
      await js(`document.getElementById('holder').value = '${typed}'; document.getElementById('pay').click()`);
      assert.equal(await js("document.getElementById('cheats').hidden"), true, `${typed} must not pay`);
      assert.match(await js("document.getElementById('holderhelp').textContent"), why);
      assert.ok((await js('document.documentElement.scrollWidth')) <= width, `${width}: the refusal does not scroll sideways`);
    }
    await js(`document.getElementById('holder').value = '${mine}'; document.getElementById('holder').blur(); document.getElementById('pay').click()`);
    await pause(900);
    assert.match(await js("document.getElementById('verdict').textContent"), /^Gate open( \(local check only\))?$/);
    assert.ok(await inView('verdict'), `${width}: the answer is on the screen`);
    assert.match(await js("document.getElementById('why').textContent"), /The pass goes to 0x529084…169ee7\./);
    assert.match(await js("document.getElementById('numbers').textContent"), new RegExp(mine.toLowerCase()));
    const node = async (status) => {
      for (let i = 0; i < 100 && (await js("document.getElementById('node').textContent")).startsWith('Asking'); i++) await pause(250);
      const said = await js("document.getElementById('node').textContent");
      // Until a node confirms, the headline must say "local check only" and show the banner.
      const verdict = await js("document.getElementById('verdict').textContent");
      const banner = await js("({ hidden: document.getElementById('banner').hidden, text: document.getElementById('banner').textContent })");
      if (said.startsWith('No BNB Chain node') && !process.env.NODE_MUST_ANSWER) {
        assert.match(verdict, /\(local check only\)$/, verdict);
        assert.equal(banner.hidden, false, 'the degraded banner shows when no node answers');
        assert.match(banner.text, /local check only, not confirmed on chain/);
        return console.log(`${width}: ${said}`);
      }
      assert.ok(said.endsWith(`Its answer: ${status}.`), said);
      assert.ok(!verdict.includes('local check only'), `confirmed verdict is plain: ${verdict}`);
      assert.equal(banner.hidden, true, 'the banner hides once a node confirms');
    };
    await node('Valid');
    await shot(`${width}-open.png`);
    for (const [name, answer] of Object.entries({ wallet: 'no such payment', price: 'no such payment', self: 'no such payment', withdraw: 'no such payment', twice: 'already used', valid: 'Gate open' })) {
      await js(`{ const b = document.querySelector('[data-try=${name}]'); b.scrollIntoView({ block: 'start', behavior: 'instant' }); b.click(); }`);
      for (let i = 0; i < 20 && !(await inView('verdict')); i++) await pause(150);
      assert.ok(await inView('verdict'), `${width}: the answer to ${name} is on the screen`);
      assert.match(await js("document.getElementById('verdict').textContent"), new RegExp(answer), name);
      await node({ 'Gate open': 'Valid', 'already used': 'AlreadyUsed' }[answer] ?? 'NotInPool');
      const label = await js("document.querySelector('#stick text').textContent");
      assert.equal(label, name === 'twice' ? 'Your receipt, already used' : 'Your receipt');
      if (name === 'twice') { await pause(500); await shot(`${width}-used.png`); }
      if (name === 'wallet') { await shot(`${width}-shut.png`); }
    }
    // Editing the holder clears the old answer and the cheat buttons; paying again reopens for the new address.
    await js("{ const h = document.getElementById('holder'); h.value = '0x' + '33'.repeat(20); h.dispatchEvent(new Event('input', { bubbles: true })); }");
    assert.equal(await js("document.getElementById('verdict').textContent"), 'Result cleared: the address changed');
    assert.equal(await js("document.getElementById('banner').hidden"), false);
    assert.equal(await js("document.getElementById('cheats').hidden"), true, 'no cheating on a stale receipt');
    assert.equal(await js("document.querySelector('[data-try=valid]').getAttribute('aria-pressed')"), 'false');
    await js("document.getElementById('pay').click()");
    await pause(900);
    assert.match(await js("document.getElementById('verdict').textContent"), /^Gate open( \(local check only\))?$/);
    assert.match(await js("document.getElementById('why').textContent"), /0x333333…333333/);
    await node('Valid');
    await js("document.getElementById('seen').scrollIntoView({ block: 'center', behavior: 'instant' })");
    await shot(`${width}-seen.png`);
    assert.match(await js("document.getElementById('proof').textContent"), /checked the receipt of that run again/);
    await js("document.getElementById('details').open = true");
    assert.ok((await js('document.documentElement.scrollWidth')) <= width, `${width}: no sideways scrolling`);
    await js("document.getElementById('ran').scrollIntoView({ behavior: 'instant' })");
    await shot(`${width}-ran.png`);
    console.log(`${width}x${height} ok. ${live}`);
  }
  assert.deepEqual(problems, []);
  await send('Browser.close').catch(() => {});
} finally {
  chrome.kill();
  await closed;
  server.close();
  await rm(profile, { recursive: true, force: true, maxRetries: 5 });
}
