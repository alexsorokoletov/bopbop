// The adb port forward exposes the phone's Chrome on this computer: it must not outlive bopbop.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CDPBrowser } from '../../src/cdp/browser.ts';
import { CDPConnection } from '../../src/cdp/connection.ts';

const MODULE = new URL('../../src/android/browser.ts', import.meta.url).href;

test('a process that exits while it connects removes the port forward', { skip: process.platform === 'win32' }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'bbm-adb-'));
  try {
    const adb = join(dir, 'adb');
    const log = join(dir, 'log');
    // port 9 (discard): nothing answers, so the connection stays open until the exit
    await writeFile(adb, `#!/bin/sh\necho "$@" >> '${log}'\ncase "$*" in *tcp:0*) echo 9;; esac\n`);
    await chmod(adb, 0o755);
    const code = `const { connectAndroid } = await import(${JSON.stringify(MODULE)});
      connectAndroid({ adb: ${JSON.stringify(adb)}, serial: 'S1' }).catch(() => {});
      setTimeout(() => process.exit(0), 1000);`;
    const child = spawn(process.execPath, ['--input-type=module', '-e', code], { stdio: 'inherit' });
    await new Promise((r) => child.once('exit', r));
    const calls = (await readFile(log, 'utf8')).trim().split('\n');
    assert.match(calls[0], /forward tcp:0/);
    assert.equal(calls.at(-1), '-s S1 forward --remove tcp:9');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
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
