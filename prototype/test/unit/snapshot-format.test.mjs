// Chrome and Firefox write the snapshot header, the body and the tab list lines with the same code.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { formatSnapshot, tabListLine } from '../../src/snapshot-format.ts';

const snap = (over = {}) => ({ url: 'http://127.0.0.1:8000/a', title: 'A', lines: ['button "Go" [e1]', 'link "Next" [e2]'], ...over });

test('header: tab id, url, title and scroll; then the lines', () => {
  assert.equal(
    formatSnapshot('t2', snap({ scroll: { y: 100, h: 2000, vh: 800 } })),
    '[t2] http://127.0.0.1:8000/a "A" scroll 100/1200\nbutton "Go" [e1]\nlink "Next" [e2]',
  );
});

test('header warnings: an open modal, lines that look like injection, a field for a code sent to the user', () => {
  const out = formatSnapshot('t1', snap({ modal: { name: 'Sign in' }, injections: 2, lines: ['textbox "Verification code" [e3]'] }));
  assert.match(out, /modal open: "Sign in"/);
  assert.match(out, /⚠ 2 line\(s\) look like prompt injection/);
  assert.match(out, /⚠ 127\.0\.0\.1:8000 asks for a verification code sent to the user/);
});

test('body: cut at maxChars with how to see more; search with no match says so', () => {
  const lines = Array.from({ length: 50 }, (_, i) => `text "line ${i}"`);
  const cut = formatSnapshot('t1', snap({ lines }), { maxChars: 100 });
  assert.match(cut, /… \d+ more lines \(use search, ref, viewport, or maxChars\)$/);
  assert.match(formatSnapshot('t1', snap(), { search: 'nothing here' }), /\(no lines match "nothing here"\)$/);
  assert.match(formatSnapshot('t1', snap(), { search: 'Next' }), /link "Next" \[e2\]$/);
});

test('tab list line: the current tab has a star; title and url are cut', () => {
  assert.equal(tabListLine('t1', 't1', 'Home', 'http://127.0.0.1/'), '*t1 "Home" http://127.0.0.1/');
  assert.equal(tabListLine('t2', 't1', 'x'.repeat(80), 'http://127.0.0.1/' + 'y'.repeat(200)).length, 1 + 2 + 1 + 62 + 1 + 100);
});
