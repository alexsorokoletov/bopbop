// The adb port forward exposes the phone's Chrome on this computer: it must not outlive bopbop.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CDPBrowser } from '../../src/cdp/browser.ts';
import { CDPConnection } from '../../src/cdp/connection.ts';
import { until } from '../helpers/overlay.mjs';

const SRC = new URL('../../src/', import.meta.url);

/** Runs node with a fake adb that logs its calls, and returns the log after the process ended. Port 9 (discard):
 *  nothing answers, so bopbop waits for Chrome until it is stopped. slow: seconds that `adb forward` takes. */
async function adbCalls(args, { slow = 0, signal } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'bbm-adb-'));
  try {
    const adb = join(dir, 'adb');
    const log = join(dir, 'log');
    await writeFile(adb, `#!/bin/sh\necho "$@" >> '${log}'\ncase "$*" in *tcp:0*) sleep ${slow}; echo 9;; esac\n`);
    await chmod(adb, 0o755);
    const env = { ...process.env, BBM_ADB: adb, BBM_ANDROID_SERIAL: 'S1', SRC: SRC.href };
    const child = spawn(process.execPath, args, { env, stdio: 'ignore' });
    const ended = new Promise((r) => child.once('exit', r));
    const calls = async () => (await readFile(log, 'utf8').catch(() => '')).trim().split('\n');
    if (signal) {
      await until(async () => (await calls()).some((l) => /tcp:0/.test(l)), 5000);
      child.kill(signal);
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
  const made = calls.findIndex((l) => /forward tcp:0/.test(l));
  assert.ok(made >= 0 && calls.indexOf('-s S1 forward --remove tcp:9') > made, calls.join('\n'));
}
const posix = { skip: process.platform === 'win32' };

test('a process that exits while it connects removes the port forward', posix, async () => {
  assertRemoved(await adbCalls(exitAfter(700)));
});
test('a process that is told to exit while adb makes the forward removes it', posix, async () => {
  assertRemoved(await adbCalls(exitAfter(200), { slow: 0.6 }));
});
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'])
  test(`the doctor stopped by ${signal} removes the port forward`, posix, async () => {
    const doctor = [fileURLToPath(new URL('server.ts', SRC)), 'doctor', '--browser', 'android'];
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
