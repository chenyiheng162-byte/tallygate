import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chromeArgs, findChrome, playwrightChromes } from './chrome.mjs';

test('CHROME= wins over every guess', () => {
  const { chrome } = findChrome({ env: { CHROME: '/opt/my/chrome' }, exists: () => true, onPath: () => '/usr/bin/chromium' });
  assert.equal(chrome, '/opt/my/chrome');
});

test('PATH, install spots, then the Playwright cache are tried in order', () => {
  assert.equal(findChrome({ onPath: (n) => (n === 'chromium' ? '/x/chromium' : null) }).chrome, '/x/chromium');
  assert.equal(findChrome({ exists: (p) => p === '/usr/bin/chromium' }).chrome, '/usr/bin/chromium');
  const pw = '/home/u/.cache/ms-playwright/chromium-1200/chrome-linux64/chrome';
  assert.equal(findChrome({ exists: (p) => p === pw, home: '/home/u', list: () => ['chromium-1200', 'ffmpeg-1011'] }).chrome, pw);
});

test('nothing found reports what was tried', () => {
  const { chrome, tried } = findChrome({ exists: () => false, home: '/home/u', list: () => [] });
  assert.equal(chrome, null);
  assert.ok(tried.includes('google-chrome') && tried.includes('/usr/bin/chromium'));
});

test('the newest Playwright Chromium comes first', () => {
  const list = () => ['chromium-999', 'chromium-1200', 'chromium_headless_shell-1200'];
  assert.match(playwrightChromes('/home/u', list)[0], /chromium-1200/);
});

test('--no-sandbox is added for root, or when asked, and only then', () => {
  assert.ok(chromeArgs('/tmp/p', { uid: 0 }).includes('--no-sandbox'));
  assert.ok(chromeArgs('/tmp/p', { uid: 1000, env: { CHROME_NO_SANDBOX: '1' } }).includes('--no-sandbox'));
  assert.ok(!chromeArgs('/tmp/p', { uid: 1000 }).includes('--no-sandbox'));
});
