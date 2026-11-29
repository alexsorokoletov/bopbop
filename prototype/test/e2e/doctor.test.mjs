// bopbop doctor, live part: a temporary relay waits for the extension and reports its build, or why it did not pair.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { pairingCheck } from '../../src/doctor.ts';
import { listenRelay } from '../../src/relay.ts';
import { launchWithExtension } from '../helpers/extension.mjs';

const PORT = 9395;
let chromium;
after(() => chromium?.close());

test('no extension: fails after the wait and says what to check', async () => {
  const r = await pairingCheck({ basePort: 9399, slots: 1, token: randomBytes(16).toString('hex'), waitMs: 500 });
  assert.equal(r.ok, false);
  assert.match(r.lines.join('\n'), /✖ the extension did not connect in 1 s/);
});

test('the extension pairs: reports the build and the port; slots taken by other sessions are named', async () => {
  const token = randomBytes(16).toString('hex');
  const other = await listenRelay({ port: PORT, token, log: () => {} }); // another session on the first slot
  chromium = await launchWithExtension({ token, port: PORT });
  try {
    const r = await pairingCheck({ basePort: PORT, slots: 3, token, waitMs: 20000 });
    const out = r.lines.join('\n');
    assert.equal(r.ok, true, out);
    assert.match(out, new RegExp(`other bopbop sessions use ${PORT}`));
    assert.match(out, new RegExp(`✔ the extension paired on port ${PORT + 1}, build "0\\.\\d+\\.\\d+ \\(`));
  } finally {
    await other.close();
  }
});

test('a wrong token: says the extension has another token and how to fix it', async () => {
  const r = await pairingCheck({ basePort: PORT, slots: 1, token: randomBytes(16).toString('hex'), waitMs: 20000 });
  assert.equal(r.ok, false);
  assert.match(r.lines.join('\n'), /✖ the extension connected but has a different token/);
});
