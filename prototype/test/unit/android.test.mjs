// The adb port forward exposes the phone's Chrome on this computer: it must not outlive bopbop.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CDPBrowser, connectCDP } from '../../src/cdp/browser.ts';
import { CDPConnection } from '../../src/cdp/connection.ts';
import { createServer as createHttpServer } from 'node:http';
import { createServer } from 'node:net';
import { WebSocketServer } from 'ws';
import { until } from '../helpers/overlay.mjs';

const SRC = new URL('../../src/', import.meta.url);

const MADE = /forward --no-rebind tcp:(\d+) /;

/** Runs node with a fake adb that logs its calls, and returns the log after the process ended. Nothing answers on the
 *  forwarded port, so bopbop waits for Chrome until it is stopped. slow: seconds that `adb forward` takes.
 *  failForward: its error. failFirst: the error of the first `forward --remove`. onForward: called with the port. */
async function adbCalls(args, { slow = 0, signal, failForward, failFirst, onForward } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'bbm-adb-'));
  try {
    const adb = join(dir, 'adb');
    const log = join(dir, 'log');
    const fail = failFirst ? `case "$*" in *--remove*) [ -e '${log}.1' ] || { touch '${log}.1'; echo "${failFirst}" >&2; exit 1; };; esac\n` : '';
    await writeFile(
      adb,
      `#!/bin/sh\necho "$@" >> '${log}'\ncase "$*" in *--no-rebind*) sleep ${slow}; ${failForward ? `echo "${failForward}" >&2; exit 1` : ':'};; esac\n${fail}`,
    );
    await chmod(adb, 0o755);
    // Without the settings of this test run: Android mode refuses those of desktop Chrome (CI sets BBM_HEADLESS).
    const inherited = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('BBM_')));
    const env = { ...inherited, BBM_ADB: adb, BBM_ANDROID_SERIAL: 'S1', SRC: SRC.href };
    const child = spawn(process.execPath, args, { env, stdio: 'ignore' });
    const ended = new Promise((r) => child.once('exit', r));
    const calls = async () => (await readFile(log, 'utf8').catch(() => '')).trim().split('\n');
    if (signal || onForward) {
      await until(async () => (await calls()).some((l) => MADE.test(l)), 5000);
      onForward?.(Number((await calls()).join('\n').match(MADE)[1]));
      if (signal) child.kill(signal);
    }
    await ended;
    return await calls();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
const exitAfter = (ms) => [
  '--input-type=module',
  '-e',
  `const { connectAndroid } = await import(process.env.SRC + 'android/browser.ts');
   connectAndroid({ adb: process.env.BBM_ADB, serial: 'S1' }).catch(() => {});
   setTimeout(() => process.exit(0), ${ms});`,
];
/** The forward was made, and removed after that. */
function assertRemoved(calls) {
  const made = calls.findIndex((l) => MADE.test(l));
  assert.ok(made >= 0 && calls.indexOf(`-s S1 forward --remove tcp:${calls[made].match(MADE)[1]}`) > made, calls.join('\n'));
}
const posix = { skip: process.platform === 'win32' };

test('a process that exits while it connects removes the port forward', posix, async () => {
  assertRemoved(await adbCalls(exitAfter(700)));
});
test('a process that is told to exit while adb makes the forward removes it', posix, async () => {
  assertRemoved(await adbCalls(exitAfter(200), { slow: 0.6 }));
});
// Chrome closes the connection at once (a fake that is no DevTools), so connectAndroid itself removes the forward.
const failsToConnect = [
  '--input-type=module',
  '-e',
  `globalThis.fetch = async () => ({ json: async () => ({ webSocketDebuggerUrl: 'ws://127.0.0.1:9' }) });
   const { connectAndroid } = await import(process.env.SRC + 'android/browser.ts');
   await connectAndroid({ adb: process.env.BBM_ADB, serial: 'S1' }).catch(() => {});
   process.exit(0);`,
];
const removals = (calls) => calls.filter((l) => /--remove/.test(l)).length;
test('a removal that failed is tried again at the exit', posix, async () => {
  assert.equal(removals(await adbCalls(failsToConnect)), 1);
  assert.equal(removals(await adbCalls(failsToConnect, { failFirst: 'error: protocol fault' })), 2);
});
test('a phone that is gone took its forwards with it: no second try', posix, async () => {
  assert.equal(removals(await adbCalls(failsToConnect, { failFirst: "error: device 'S1' not found" })), 1);
});
test('a forward that adb made but did not confirm is removed', posix, async () => {
  assertRemoved(await adbCalls(failsToConnect, { slow: 7 })); // longer than bopbop waits
  assertRemoved(await adbCalls(failsToConnect, { failForward: 'error: protocol fault' }));
});
test('a port that another program took first is not removed', posix, async () => {
  assert.equal(removals(await adbCalls(failsToConnect, { failForward: 'error: cannot bind listener: Address already in use' })), 0);
  assert.equal(removals(await adbCalls(failsToConnect, { failForward: 'error: cannot rebind existing socket' })), 0);
});
const doctor = [fileURLToPath(new URL('server.ts', SRC)), 'doctor', '--browser', 'android'];
test('the doctor ends when Chrome stops answering after the connection', { ...posix, timeout: 20000 }, async () => {
  let server;
  const onForward = (port) => {
    server = createHttpServer((_, res) => res.end(JSON.stringify({ webSocketDebuggerUrl: `ws://127.0.0.1:${port}` }))).listen(port, '127.0.0.1');
    new WebSocketServer({ server }).on('connection', (ws) =>
      ws.on('message', (raw) => {
        const { id, method } = JSON.parse(raw);
        if (method !== 'Browser.getVersion') ws.send(JSON.stringify({ id, result: { targetInfos: [] } }));
      }),
    );
  };
  try {
    assertRemoved(await adbCalls(doctor, { onForward }));
  } finally {
    server?.close();
    server?.closeAllConnections();
  }
});
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'])
  test(`the doctor stopped by ${signal} removes the port forward`, posix, async () => {
    assertRemoved(await adbCalls(doctor, { signal }));
  });

test('close() ends when the browser does not answer, and runs the cleanup', { timeout: 5000 }, async () => {
  const conn = new CDPConnection({ send: () => {}, onMessage: () => {}, onClose: () => {}, close: () => {} });
  let cleaned = false;
  const browser = new CDPBrowser(conn, { own: new Set(['t1']), onClose: () => (cleaned = true) });
  const t0 = Date.now();
  await browser.close();
  assert.ok(cleaned);
  assert.ok(Date.now() - t0 < 1500, 'inside the 2 s that the server has to shut down');
});

test('close() also closes a tab whose creation is not confirmed yet', async () => {
  const closed = [];
  let deliver;
  const conn = new CDPConnection({
    send: (raw) => {
      const { id, method, params } = JSON.parse(raw);
      if (method === 'Target.closeTarget') closed.push(params.targetId);
      const slow = method === 'Target.createTarget' ? 100 : 0;
      setTimeout(() => deliver(JSON.stringify({ id, result: { targetId: 't9' } })), slow);
    },
    onMessage: (cb) => (deliver = cb),
    onClose: () => {},
    close: () => {},
  });
  const browser = new CDPBrowser(conn, { own: new Set() });
  const opening = browser.createTab('about:blank');
  await browser.close();
  assert.deepEqual(closed, ['t9']);
  assert.equal(await opening, 't9');
});

test('a browser that stops answering while we connect fails the connection', { timeout: 5000 }, async () => {
  const mute = createServer(() => {}).listen(0, '127.0.0.1'); // no WebSocket handshake
  const silent = new WebSocketServer({ port: 0, host: '127.0.0.1' }); // a handshake, then no answer to a command
  const dropped = new Promise((r) => silent.on('connection', (ws) => ws.on('close', r)));
  await until(() => mute.address() && silent.address(), 1000, 10);
  try {
    for (const server of [mute, silent])
      await assert.rejects(connectCDP(`ws://127.0.0.1:${server.address().port}`, { timeoutMs: 200 }), /did not finish connecting/);
    await dropped; // and does not leave it open
  } finally {
    mute.close();
    silent.close();
  }
});

test('popups opened while disconnected join the session in any order, and no tab of the user does', async () => {
  const page = (targetId, openerId) => ({ targetId, openerId, type: 'page', url: 'about:blank', title: '' });
  const targetInfos = [page('c', 'b'), page('b', 'a'), page('a', 'root'), page('userPopup', 'user'), page('user'), page('root')];
  let deliver;
  const conn = new CDPConnection({
    send: (raw) => setImmediate(() => deliver(JSON.stringify({ id: JSON.parse(raw).id, result: { targetInfos } }))),
    onMessage: (cb) => (deliver = cb),
    onClose: () => {},
    close: () => {},
  });
  const browser = new CDPBrowser(conn, { own: new Set(['root']) });
  await browser.init();
  assert.deepEqual(new Set(browser.targets.keys()), new Set(['root', 'a', 'b', 'c']));
});
