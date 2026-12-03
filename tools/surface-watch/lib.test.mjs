import { test } from 'node:test';
import assert from 'node:assert/strict';
import { diffSets, diffTools, schemaParams, parseTracker, appendRows, stableJson, normalizeTools, gitPath } from './lib.mjs';

test('diffSets: added and removed, sorted', () => {
  assert.deepEqual(diffSets(['b', 'a', 'c'], ['c', 'd', 'a']), { added: ['d'], removed: ['b'] });
  assert.deepEqual(diffSets(null, ['x']), { added: ['x'], removed: [] });
  assert.deepEqual(diffSets(['x'], ['x']), { added: [], removed: [] });
});

test('diffTools: added, removed, param changes', () => {
  const prev = { a: { params: { x: 'string!', y: 'number' } }, gone: { params: {} } };
  const cur = { a: { params: { x: 'string', z: 'boolean' } }, fresh: { params: {} } };
  assert.deepEqual(diffTools(prev, cur), {
    added: ['fresh'],
    removed: ['gone'],
    changed: { a: { added: ['z'], removed: ['y'], retyped: ['x: string! -> string'] } },
  });
  assert.deepEqual(diffTools(cur, cur), { added: [], removed: [], changed: {} });
});

test('schemaParams: JSON schema to compact signatures', () => {
  const s = {
    type: 'object',
    properties: {
      a: { type: 'string' },
      b: { type: 'number' },
      c: { enum: ['x', 'y'] },
      d: { type: 'array', items: { type: 'string' } },
    },
    required: ['a'],
  };
  assert.deepEqual(schemaParams(s), { a: 'string!', b: 'number', c: 'enum(x|y)', d: 'string[]' });
  assert.deepEqual(schemaParams(undefined), {});
});

const TRACKER = `# Tracker

| id | source | feature | first seen | evidence | ext mode | effort | status | note |
|---|---|---|---|---|---|---|---|---|
| cdp:Page.printToPDF | cdp | print | 2026-12-03 | [x](u) | yes | S | planned | human note |
`;

test('parseTracker: reads ids', () => {
  assert.deepEqual([...parseTracker(TRACKER)], ['cdp:Page.printToPDF']);
});

test('appendRows: adds only unseen ids, keeps existing rows untouched', () => {
  const rows = [
    { id: 'cdp:Page.printToPDF', source: 'cdp', feature: 'changed text', date: '2026-12-10' },
    {
      id: 'cic:gif_creator',
      source: 'cic',
      feature: 'GIF | recording',
      date: '2026-12-10',
      evidence: 'u2',
      ext: 'yes',
    },
  ];
  const { text, added } = appendRows(TRACKER, rows);
  assert.deepEqual(added, ['cic:gif_creator']);
  assert.match(text, /\| cdp:Page\.printToPDF \| cdp \| print \| 2026-12-03 .* planned \| human note \|/);
  assert.match(text, /\| cic:gif_creator \| cic \| GIF \/ recording \| 2026-12-10 \| u2 \| yes \| \? \| new \| {2}\|\n$/);
  // idempotent
  assert.equal(appendRows(text, rows).text, text);
});

test('stableJson: sorted keys, same output for same data', () => {
  assert.equal(stableJson({ b: 1, a: { d: 2, c: [3] } }), stableJson({ a: { c: [3], d: 2 }, b: 1 }));
  assert.ok(stableJson({ b: 1, a: 2 }).indexOf('"a"') < stableJson({ b: 1, a: 2 }).indexOf('"b"'));
});

test('schemaParams: nested object fields are separate paths, so a change inside them shows in the diff', () => {
  const tool = (step) => [{ name: 'act', inputSchema: { type: 'object', required: ['steps'], properties: { steps: { type: 'array', items: { type: 'object', properties: step } }, opts: { type: 'object', required: ['q'], properties: { q: { type: 'number' } } } } } }];
  const before = normalizeTools(tool({ click: { type: 'string' }, ref: { type: 'string' } }));
  assert.equal(before.act.params['steps[].click'], 'string');
  assert.equal(before.act.params['opts.q'], 'number!');
  const after = normalizeTools(tool({ ref: { type: 'string' }, hover: { type: 'string' } }));
  const d = diffTools(before, after);
  assert.deepEqual(d.changed.act.added, ['steps[].hover']);
  assert.deepEqual(d.changed.act.removed, ['steps[].click']);
});

test('gitPath: Windows separators become the forward slashes git HEAD:<path> needs', () => {
  assert.equal(gitPath('surface\\cdp.json'), 'surface/cdp.json');
  assert.equal(gitPath('surface/cdp.json'), 'surface/cdp.json');
});
