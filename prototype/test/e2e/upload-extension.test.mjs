// Extension mode upload: a real install has no "Allow access to file URLs", so chrome.debugger refuses
// DOM.setFileInputFiles and file drops ("Not allowed"). bopbop sends the file bytes into the page instead.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { startServer } from '../../../fixtures/server.mjs';
import { startRelay } from '../../src/relay.ts';
import { Controller } from '../../src/controller.ts';
import { launchWithExtension } from '../helpers/extension.mjs';

const PORT = 9386;
let srv, chromium, browser, c, file;
before(async () => {
  srv = await startServer({ port: 0 });
  const token = randomBytes(16).toString('hex');
  const relay = startRelay({ port: PORT, token, timeoutMs: 30000, log: () => {} });
  chromium = await launchWithExtension({ token, port: PORT });
  browser = await relay;
  c = new Controller(browser, { front: false });
  await c.init();
  mkdirSync(join(tmpdir(), 'bbm-uploads'), { recursive: true });
  file = join(mkdtempSync(join(tmpdir(), 'bbm-uploads', 'up-')), 'notes.txt');
  writeFileSync(file, 'hello upload\n');
});
after(async () => {
  await browser?.close().catch(() => {});
  await chromium?.close();
  await srv?.close();
});

test('a file input gets the file without the file-URL permission (GitHub comment box)', async () => {
  await c.navigate(`${srv.base}/drop-zone/`);
  const r = await c.act([{ upload: 'css=#gh-file', files: [file] }]);
  assert.match(r.text, /files set in the page/);
  assert.match(r.text, /picked notes\.txt:text\/plain:13:hello upload/);
});

test('a drop zone gets the file without the file-URL permission', async () => {
  await c.navigate(`${srv.base}/drop-zone/`);
  const r = await c.act([{ upload: 'role=button[name=Drop files here]', files: [file] }]);
  assert.match(r.text, /files dropped in the page/);
  assert.match(r.text, /dropped notes\.txt:text\/plain:13:hello upload/);
});

test('an upload aimed at the label "Paste, drop, or click to add files" goes to the hidden input inside it', async () => {
  await c.navigate(`${srv.base}/drop-zone/`);
  const r = await c.act([{ upload: 'text=Paste, drop, or click to add files', files: [file] }]);
  assert.match(r.text, /picked notes\.txt:text\/plain:13:hello upload/);
});

test('css= still prefers a visible element over a hidden file input (click/type are not redirected)', async () => {
  await c.navigate(`${srv.base}/drop-zone/`);
  await c.act([{ type: 'css=input', text: 'hello' }]);
  assert.equal(await c.evaluate({ expression: 'document.getElementById("title").value' }), 'hello');
});
