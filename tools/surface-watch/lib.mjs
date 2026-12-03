// Shared helpers for the surface-watch scripts: snapshot I/O, diffs, tracker append.
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
export const SURFACE = join(ROOT, 'surface');
export const TRACKER = join(SURFACE, 'TRACKER.md');
export const today = () => new Date().toISOString().slice(0, 10);

/** Items in cur and not in prev (added), and the reverse (removed). prev null = no baseline. */
export function diffSets(prev, cur) {
  const p = new Set(prev || []);
  const c = new Set(cur);
  return {
    added: [...c].filter((x) => !p.has(x)).sort(),
    removed: [...p].filter((x) => !c.has(x)).sort(),
  };
}

/** Tool maps { name: { params: { p: sig } } } -> added/removed tools and per-tool param changes. */
export function diffTools(prev, cur) {
  const { added, removed } = diffSets(Object.keys(prev || {}), Object.keys(cur));
  const changed = {};
  for (const name of Object.keys(cur).sort()) {
    if (!prev?.[name]) continue;
    const a = prev[name].params || {};
    const b = cur[name].params || {};
    const d = diffSets(Object.keys(a), Object.keys(b));
    const retyped = Object.keys(b)
      .filter((k) => k in a && a[k] !== b[k])
      .sort()
      .map((k) => `${k}: ${a[k]} -> ${b[k]}`);
    if (d.added.length || d.removed.length || retyped.length) changed[name] = { ...d, retyped };
  }
  return { added, removed, changed };
}

function typeSig(s = {}) {
  if (s.enum) return `enum(${s.enum.join('|')})`;
  if (s.type === 'array') return `${typeSig(s.items)}[]`;
  if (s.anyOf || s.oneOf) return (s.anyOf || s.oneOf).map(typeSig).join('|');
  return Array.isArray(s.type) ? s.type.join('|') : s.type || 'any';
}

/** JSON schema of a tool input -> { param: "type" } with "!" for required. Fields of nested objects
 *  get their own path ("steps[].click", "opts.q"), so a change inside a parameter shows in the diff. */
export function schemaParams(schema, prefix = '', out = {}) {
  const req = new Set(schema?.required || []);
  for (const [k, v] of Object.entries(schema?.properties || {})) {
    const path = prefix + k;
    out[path] = typeSig(v) + (req.has(k) ? '!' : '');
    let inner = v;
    let suffix = '';
    while (inner?.type === 'array' && inner.items) {
      inner = inner.items;
      suffix += '[]';
    }
    if (inner?.properties) schemaParams(inner, `${path}${suffix}.`, out);
  }
  return out;
}

/** MCP tools/list result (or array of tools) -> { name: { params } }, optional name prefix stripped. */
export function normalizeTools(list, prefix = '') {
  const tools = Array.isArray(list) ? list : list?.tools || list?.result?.tools || [];
  const out = {};
  for (const t of tools) out[t.name.replace(prefix, '')] = { params: schemaParams(t.inputSchema || t.input_schema) };
  return out;
}

/** JSON with sorted object keys, 1-space indent: the same data always gives the same bytes. */
export function stableJson(v) {
  const sort = (x) =>
    Array.isArray(x)
      ? x.map(sort)
      : x && typeof x === 'object'
        ? Object.fromEntries(
            Object.keys(x)
              .sort()
              .map((k) => [k, sort(x[k])]),
          )
        : x;
  return JSON.stringify(sort(v), null, 1) + '\n';
}

/** A relative path as git tree paths spell it (forward slashes, also on Windows). */
export const gitPath = (rel) => rel.split('\\').join('/');

/** The snapshot as committed at HEAD (the "previous" one), else null. */
export function previousSnapshot(name) {
  const rel = relative(ROOT, join(SURFACE, name));
  try {
    return JSON.parse(
      execFileSync('git', ['show', `HEAD:${gitPath(rel)}`], {
        cwd: ROOT,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
      }),
    );
  } catch {
    return null;
  }
}

export function writeSnapshot(name, data) {
  mkdirSync(SURFACE, { recursive: true });
  const file = join(SURFACE, name);
  const text = stableJson(data);
  const old = existsSync(file) ? readFileSync(file, 'utf8') : null;
  if (old !== text) writeFileSync(file, text);
  return old !== text;
}

export function printToolDiff(label, d) {
  const lines = [];
  if (d.added.length) lines.push(`  + tools: ${d.added.join(', ')}`);
  if (d.removed.length) lines.push(`  - tools: ${d.removed.join(', ')}`);
  for (const [n, c] of Object.entries(d.changed))
    lines.push(`  ~ ${n}:${c.added.map((x) => ` +${x}`).join('')}${c.removed.map((x) => ` -${x}`).join('')}${c.retyped.map((x) => ` (${x})`).join('')}`);
  console.log(`${label}: ${lines.length ? 'changed' : 'no change'}`);
  for (const l of lines) console.log(l);
}

// ---- tracker ----

const cell = (s) =>
  String(s ?? '')
    .replace(/\|/g, '/')
    .replace(/\n/g, ' ');

export function parseTracker(text) {
  const ids = new Set();
  for (const line of text.split('\n')) {
    const m = /^\|\s*([a-z0-9-]+:[^|]+?)\s*\|/.exec(line);
    if (m) ids.add(m[1]);
  }
  return ids;
}

/** Append rows whose id is not in the tracker yet. Never edits or deletes existing rows. */
export function appendRows(text, rows) {
  const ids = parseTracker(text);
  const added = [];
  let out = text.endsWith('\n') ? text : text + '\n';
  for (const r of rows) {
    if (ids.has(r.id)) continue;
    ids.add(r.id);
    added.push(r.id);
    out +=
      `| ${[r.id, r.source, r.feature, r.date || today(), r.evidence, r.ext ?? '?', r.effort ?? '?', r.status ?? 'new', r.note].map(cell).join(' | ')} |`.replace(
        / {2,}\|/g,
        '  |',
      ) + '\n';
  }
  return { text: out, added };
}

export function updateTracker(rows) {
  const { text, added } = appendRows(readFileSync(TRACKER, 'utf8'), rows);
  if (added.length) writeFileSync(TRACKER, text);
  console.log(`tracker: ${added.length ? `+${added.length} rows: ${added.join(', ')}` : 'no new rows'}`);
  return added;
}

/** Tool names a source has that bopbop covers, from equivalents.json (maintained by hand). */
export function equivalents(source) {
  return JSON.parse(readFileSync(join(ROOT, 'tools', 'surface-watch', 'equivalents.json'), 'utf8'))[source] || {};
}

export async function fetchText(url) {
  const r = await fetch(url, { headers: { 'user-agent': 'surface-watch' } });
  if (!r.ok) throw new Error(`${url}: HTTP ${r.status}`);
  return r.text();
}
