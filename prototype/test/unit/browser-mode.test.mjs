// One set of settings picks the browser and the mode, for Chrome and Firefox alike: BBM_BROWSER + BBM_MODE, or the
// same choices as command-line flags. Wrong values and settings for the other browser stop the server with a fix.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { resolveBrowser, parseCli, USAGE } from '../../src/browser-mode.ts';

const SERVER = new URL('../../src/server.ts', import.meta.url).pathname;
const BBM_VARS = ['BBM_BROWSER', 'BBM_MODE', 'BBM_HEADLESS', 'BBM_CDP_URL', 'BBM_FIREFOX_LAUNCH', 'BBM_FIREFOX_BIDI', 'BBM_FIREFOX_XPI', 'BBM_FF_XPI'];
const run = (args, env = {}) => {
  const clean = Object.fromEntries(Object.entries(process.env).filter(([k]) => !BBM_VARS.includes(k)));
  return spawnSync(process.execPath, [SERVER, ...args], { env: { ...clean, BBM_NATIVE_HOST: '0', ...env }, input: '', timeout: 20000, encoding: 'utf8' });
};

test('no settings: Chrome, extension mode', () => {
  assert.deepEqual(resolveBrowser({}), { browser: 'chrome', mode: 'extension', headless: true, warnings: [] });
});

test('BBM_MODE takes the same values for Chrome and Firefox', () => {
  for (const browser of ['chrome', 'firefox']) {
    for (const mode of ['extension', 'launch']) assert.equal(resolveBrowser({ BBM_BROWSER: browser, BBM_MODE: mode }).mode, mode);
  }
  assert.deepEqual(resolveBrowser({ BBM_MODE: 'connect', BBM_CDP_URL: 'http://127.0.0.1:9333' }), {
    browser: 'chrome',
    mode: 'connect',
    cdpUrl: 'http://127.0.0.1:9333',
    headless: true,
    warnings: [],
  });
  assert.equal(resolveBrowser({ BBM_MODE: 'connect' }).cdpUrl, 'http://127.0.0.1:9222');
  const ff = resolveBrowser({ BBM_BROWSER: 'firefox', BBM_MODE: 'connect', BBM_FIREFOX_BIDI: '9222' });
  assert.equal(ff.mode, 'connect');
  assert.equal(ff.bidiPort, 9222);
});

test('values ignore case and spaces; "attach" is a name for connect', () => {
  assert.equal(resolveBrowser({ BBM_BROWSER: ' Firefox ' }).browser, 'firefox');
  assert.equal(resolveBrowser({ BBM_MODE: 'Launch' }).mode, 'launch');
  assert.equal(resolveBrowser({ BBM_BROWSER: 'firefox', BBM_MODE: 'attach', BBM_FIREFOX_BIDI: '9222' }).mode, 'connect');
});

test('a wrong value stops the server and names the valid values', () => {
  assert.throws(() => resolveBrowser({ BBM_BROWSER: 'safari' }), /BBM_BROWSER.*"safari".*chrome.*firefox/);
  // a typo must not quietly start a different browser
  assert.throws(() => resolveBrowser({ BBM_MODE: 'lauch' }), /BBM_MODE.*"lauch".*extension.*launch.*connect/);
  assert.throws(() => resolveBrowser({ BBM_HEADLESS: 'yes' }), /BBM_HEADLESS.*1.*0/);
});

test('Firefox connect needs the BiDi port', () => {
  assert.throws(() => resolveBrowser({ BBM_BROWSER: 'firefox', BBM_MODE: 'connect' }), /BBM_FIREFOX_BIDI/);
  assert.throws(() => resolveBrowser({ BBM_BROWSER: 'firefox', BBM_MODE: 'connect', BBM_FIREFOX_BIDI: 'abc' }), /port number/);
});

test('a setting for the other browser stops the server', () => {
  for (const env of [{ BBM_FIREFOX_LAUNCH: '1' }, { BBM_FIREFOX_BIDI: '9222' }, { BBM_FIREFOX_XPI: '/x.xpi' }, { BBM_FF_XPI: '/x.xpi' }])
    assert.throws(() => resolveBrowser(env), /BBM_BROWSER=firefox/, JSON.stringify(env));
  assert.throws(() => resolveBrowser({ BBM_BROWSER: 'firefox', BBM_CDP_URL: 'http://127.0.0.1:9222' }), /BBM_CDP_URL.*Chrome.*BBM_FIREFOX_BIDI/);
  assert.throws(() => resolveBrowser({ BBM_BROWSER: 'chrome', BBM_MODE: 'connect', BBM_FIREFOX_BIDI: '9222' }), /BBM_BROWSER=firefox/);
});

test('Chrome-only launch settings are ignored with a warning in Firefox mode', () => {
  const r = resolveBrowser({ BBM_BROWSER: 'firefox', BBM_CHROME: '/c', BBM_CHROME_ARGS: '--x' });
  assert.equal(r.warnings.length, 1);
  assert.match(r.warnings[0], /BBM_CHROME, BBM_CHROME_ARGS.*ignored/);
});

test('the old Firefox settings still work', () => {
  assert.equal(resolveBrowser({ BBM_BROWSER: 'firefox', BBM_FIREFOX_LAUNCH: '1' }).mode, 'launch');
  const attach = resolveBrowser({ BBM_BROWSER: 'firefox', BBM_FIREFOX_BIDI: '9222' });
  assert.equal(attach.mode, 'connect');
  assert.equal(attach.bidiPort, 9222);
  // both: launch wins, as before, with a warning
  const both = resolveBrowser({ BBM_BROWSER: 'firefox', BBM_FIREFOX_LAUNCH: '1', BBM_FIREFOX_BIDI: '9222' });
  assert.equal(both.mode, 'launch');
  assert.match(both.warnings.join('\n'), /BBM_FIREFOX_BIDI is ignored/);
  assert.equal(resolveBrowser({ BBM_BROWSER: 'firefox', BBM_FF_XPI: '/a.xpi' }).xpi, '/a.xpi');
  assert.equal(resolveBrowser({ BBM_BROWSER: 'firefox', BBM_FIREFOX_XPI: '/b.xpi', BBM_FF_XPI: '/a.xpi' }).xpi, '/b.xpi');
});

test('an old Firefox setting that disagrees with BBM_MODE stops the server', () => {
  assert.throws(() => resolveBrowser({ BBM_BROWSER: 'firefox', BBM_MODE: 'extension', BBM_FIREFOX_LAUNCH: '1' }), /BBM_FIREFOX_LAUNCH=1.*BBM_MODE=extension/);
  assert.throws(() => resolveBrowser({ BBM_BROWSER: 'firefox', BBM_MODE: 'launch', BBM_FIREFOX_BIDI: '9222' }), /BBM_FIREFOX_BIDI.*BBM_MODE=launch/);
});

test('BBM_HEADLESS: 1 = no window, 0 = a window; unset = Chrome headless, Firefox with a window', () => {
  assert.equal(resolveBrowser({ BBM_MODE: 'launch' }).headless, true);
  assert.equal(resolveBrowser({ BBM_MODE: 'launch', BBM_HEADLESS: '0' }).headless, false);
  assert.equal(resolveBrowser({ BBM_BROWSER: 'firefox', BBM_MODE: 'launch' }).headless, false);
  assert.equal(resolveBrowser({ BBM_BROWSER: 'firefox', BBM_MODE: 'launch', BBM_HEADLESS: '1' }).headless, true);
});

test('flags set the same choices and win over the environment', () => {
  assert.deepEqual(parseCli([]), { command: 'serve', env: {} });
  assert.deepEqual(parseCli(['--browser', 'firefox']), { command: 'serve', env: { BBM_BROWSER: 'firefox' } });
  assert.deepEqual(parseCli(['--browser=firefox', '--launch', '--headless']), {
    command: 'serve',
    env: { BBM_BROWSER: 'firefox', BBM_MODE: 'launch', BBM_HEADLESS: '1' },
  });
  assert.deepEqual(parseCli(['--mode', 'extension', '--headed']), { command: 'serve', env: { BBM_MODE: 'extension', BBM_HEADLESS: '0' } });
  assert.deepEqual(parseCli(['doctor', '--browser', 'firefox']), { command: 'doctor', env: { BBM_BROWSER: 'firefox' } });
  assert.deepEqual(parseCli(['--help']).command, 'help');
  assert.match(USAGE, /--browser chrome\|firefox/);
});

test('--connect takes the browser address: a CDP URL for Chrome, the BiDi port for Firefox', () => {
  assert.deepEqual(parseCli(['--connect', 'http://127.0.0.1:9333']).env, { BBM_MODE: 'connect', BBM_CDP_URL: 'http://127.0.0.1:9333' });
  assert.deepEqual(parseCli(['--connect', '9222', '--browser', 'firefox']).env, {
    BBM_BROWSER: 'firefox',
    BBM_MODE: 'connect',
    BBM_FIREFOX_BIDI: '9222',
  });
  // the browser can come from the environment
  assert.deepEqual(parseCli(['--connect', '9222'], { BBM_BROWSER: 'firefox' }).env, { BBM_MODE: 'connect', BBM_FIREFOX_BIDI: '9222' });
  const r = resolveBrowser({ BBM_BROWSER: 'firefox', ...parseCli(['--connect', '9222'], { BBM_BROWSER: 'firefox' }).env });
  assert.equal(r.bidiPort, 9222);
});

test('an unknown flag or a flag with no value stops with the usage', () => {
  assert.throws(() => parseCli(['--firefox']), /unknown option --firefox[\s\S]*Usage/);
  assert.throws(() => parseCli(['--browser']), /--browser needs a value/);
  assert.throws(() => parseCli(['--connect']), /--connect needs a value/);
  assert.throws(() => parseCli(['serve']), /unknown command "serve"/);
});

test('the command line: --help prints the usage; a bad flag or setting exits 2 before anything listens', () => {
  const help = run(['--help']);
  assert.equal(help.status, 0);
  assert.match(help.stdout, /Usage: bopbop/);
  const flag = run(['--firefox']);
  assert.equal(flag.status, 2);
  assert.match(flag.stderr, /unknown option --firefox/);
  const typo = run([], { BBM_MODE: 'lauch' });
  assert.equal(typo.status, 2);
  assert.match(typo.stderr, /BBM_MODE="lauch" is not valid/);
  const other = run(['doctor'], { BBM_FIREFOX_LAUNCH: '1' });
  assert.equal(other.status, 2);
  assert.match(other.stderr, /BBM_FIREFOX_LAUNCH is for Firefox: set BBM_BROWSER=firefox/);
});

test('android takes its own settings and refuses those of the desktop browsers', () => {
  const choice = resolveBrowser({ BBM_BROWSER: 'android', BBM_ANDROID_SERIAL: 'R1', BBM_ADB: '/opt/adb' });
  assert.deepEqual(choice.android, { adb: '/opt/adb', serial: 'R1' });
  assert.throws(() => resolveBrowser({ BBM_BROWSER: 'android', BBM_CDP_URL: 'http://127.0.0.1:9222' }), /BBM_CDP_URL is not for Android/);
  assert.throws(() => resolveBrowser({ BBM_BROWSER: 'android', BBM_MODE: 'launch' }), /BBM_MODE is not for Android/);
});
