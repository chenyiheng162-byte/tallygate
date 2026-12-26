// Finds a Chrome/Chromium for test/page.check.mjs without making the caller spell out a path.
// CHROME=<path> always wins. Otherwise: PATH names, the usual Linux/macOS install spots, and
// Playwright's downloaded Chromium under ~/.cache/ms-playwright.
import { existsSync, readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

export const PATH_NAMES = ['google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser', 'chrome'];
export const INSTALL_PATHS = [
  '/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/usr/bin/chromium', '/usr/bin/chromium-browser',
  '/snap/bin/chromium', '/opt/google/chrome/chrome',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Chromium.app/Contents/MacOS/Chromium',
];

/** Playwright cache dirs, newest first, e.g. chromium-1200/chrome-linux64/chrome. */
export function playwrightChromes(home = homedir(), list = (d) => readdirSync(d)) {
  const cache = join(home, '.cache', 'ms-playwright');
  let names;
  try { names = list(cache); } catch { return []; }
  return names
    .filter((n) => /^chromium-\d+$/.test(n))
    .sort((a, b) => Number(b.slice(9)) - Number(a.slice(9)))
    .flatMap((n) => [
      join(cache, n, 'chrome-linux64', 'chrome'),
      join(cache, n, 'chrome-linux', 'chrome'),
      join(cache, n, 'chrome-mac', 'Chromium.app', 'Contents', 'MacOS', 'Chromium'),
    ]);
}

/**
 * @param env process.env-like; @param exists path predicate; @param onPath name -> path|null
 * Returns { chrome, tried } — chrome is null when nothing was found, tried lists what was checked.
 */
export function findChrome({ env = {}, exists = existsSync, onPath = () => null, home = homedir(), list } = {}) {
  if (env.CHROME) return { chrome: env.CHROME, tried: [env.CHROME] };
  const tried = [];
  for (const name of PATH_NAMES) {
    tried.push(name);
    const found = onPath(name);
    if (found) return { chrome: found, tried };
  }
  for (const path of [...INSTALL_PATHS, ...playwrightChromes(home, list)]) {
    tried.push(path);
    if (exists(path)) return { chrome: path, tried };
  }
  return { chrome: null, tried };
}

/** Chrome refuses to run sandboxed as root; containers and CI images often are root. */
export function chromeArgs(profile, { uid = process.getuid?.(), env = {} } = {}) {
  const args = ['--headless=new', '--mute-audio', '--disable-gpu', '--no-first-run',
    '--remote-debugging-port=0', `--user-data-dir=${profile}`, 'about:blank'];
  if (uid === 0 || env.CHROME_NO_SANDBOX === '1') args.splice(1, 0, '--no-sandbox');
  return args;
}
