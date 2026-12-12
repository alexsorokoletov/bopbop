// The add-on listing data that web-ext sends to Firefox Add-ons must fit the AMO API limits, or the upload fails.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const file = process.env.BBM_AMO_METADATA || new URL('../../firefox-extension/amo/metadata.json', import.meta.url);
const meta = JSON.parse(readFileSync(file, 'utf8'));

const text = (v) => (typeof v === 'string' ? v : (v?.['en-US'] ?? ''));

test('AMO limits: name 50, summary 250, version notes 3000 characters', () => {
  assert.ok(text(meta.name).length <= 50, `name has ${text(meta.name).length} characters`);
  assert.ok(text(meta.summary).length <= 250, `summary has ${text(meta.summary).length} characters`);
  const notes = meta.version?.approval_notes ?? '';
  assert.ok(notes.length <= 3000, `version.approval_notes has ${notes.length} characters (limit 3000)`);
});
