#!/usr/bin/env node
// CDP surface: latest protocol (ChromeDevTools/devtools-protocol, json/) vs the CDP methods bopbop uses.
// Writes surface/cdp.json, prints used/unused/new/removed vs the committed snapshot, appends tracker rows for
// curated useful methods (cdp-useful.json) that bopbop does not use and for protocol commands new since last run.
// Usage: node tools/surface-watch/cdp.mjs [--no-tracker]
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { ROOT, diffSets, previousSnapshot, writeSnapshot, updateTracker, fetchText, today } from './lib.mjs';

const REPO = 'ChromeDevTools/devtools-protocol';
const DEBUGGER_DOC = 'https://developer.chrome.com/docs/extensions/reference/api/debugger';
// Fallback copy of the "Restricted domains" list in DEBUGGER_DOC (read 2026-12-03); the script re-reads the doc each run.
const DEBUGGER_DOMAINS_FALLBACK =
  'Accessibility Audits CacheStorage Console CSS Database Debugger DOM DOMDebugger DOMSnapshot Emulation Fetch IO Input Inspector Log Network Overlay Page Performance Runtime Storage Target Tracing WebAudio WebAuthn'.split(
    ' ',
  );
const SOURCES = ['prototype/src', 'prototype/extension/src'];

async function extensionDomains() {
  try {
    const text = (await fetchText(DEBUGGER_DOC)).replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ');
    const m = /The available domains are:(.*?)\./.exec(text);
    const list = m?.[1]
      .replace(/\band\b/g, ',')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    if (list?.length > 5) return { list, from: DEBUGGER_DOC };
  } catch (e) {
    console.error(`  ! ${e.message}`);
  }
  console.error(`  ! ${DEBUGGER_DOC} not parsed: using the fallback domain list`);
  return { list: DEBUGGER_DOMAINS_FALLBACK, from: DEBUGGER_DOC };
}

function flags(x) {
  return [x.experimental && 'exp', x.deprecated && 'dep'].filter(Boolean).join(',');
}

function files(dir) {
  const out = [];
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) out.push(...files(p));
    else if (/\.(ts|mjs|js)$/.test(name)) out.push(p);
  }
  return out;
}

/** Quoted 'Domain.method' strings in bopbop sources whose Domain is a protocol domain. */
export function usedMethods(domainNames) {
  const used = new Set();
  for (const dir of SOURCES)
    for (const f of files(join(ROOT, dir)))
      for (const m of readFileSync(f, 'utf8').matchAll(/['"`]([A-Z][A-Za-z]+)\.([a-z][A-Za-z]+)['"`]/g)) if (domainNames.has(m[1])) used.add(`${m[1]}.${m[2]}`);
  return [...used].sort();
}

async function main() {
  const noTracker = process.argv.includes('--no-tracker');
  const head = JSON.parse(await fetchText(`https://api.github.com/repos/${REPO}/commits/master`));
  const sha = head.sha;
  const raw = (p) => fetchText(`https://raw.githubusercontent.com/${REPO}/${sha}/${p}`);
  const [pkg, browser, js] = await Promise.all([raw('package.json'), raw('json/browser_protocol.json'), raw('json/js_protocol.json')]);
  const ext = await extensionDomains();
  const extSet = new Set(ext.list);

  const domains = {};
  for (const d of [...JSON.parse(browser).domains, ...JSON.parse(js).domains]) {
    domains[d.domain] = {
      flags: flags(d),
      ext: extSet.has(d.domain),
      commands: Object.fromEntries((d.commands || []).map((c) => [c.name, flags(c)])),
      events: Object.fromEntries((d.events || []).map((e) => [e.name, flags(e)])),
    };
  }
  const all = (kind) => Object.entries(domains).flatMap(([d, v]) => Object.keys(v[kind]).map((n) => `${d}.${n}`));
  const commands = all('commands');
  const events = all('events');
  const known = new Set([...commands, ...events]);
  const used = usedMethods(new Set(Object.keys(domains)));
  const usedKnown = used.filter((m) => known.has(m));
  const usedGone = used.filter((m) => !known.has(m));

  const snap = {
    source: `https://github.com/${REPO}/tree/${sha}/json`,
    sha,
    version: JSON.parse(pkg).version,
    extensionDomainsSource: ext.from,
    extensionDomains: ext.list,
    domains,
    used,
  };
  const prev = previousSnapshot('cdp.json');
  const prevAll = prev
    ? Object.entries(prev.domains).flatMap(([d, v]) => [...Object.keys(v.commands), ...Object.keys(v.events)].map((n) => `${d}.${n}`))
    : null;
  const proto = diffSets(prevAll, [...known]);
  const usage = diffSets(prev?.used, used);
  const changed = writeSnapshot('cdp.json', snap);

  const usedCmds = usedKnown.filter((m) => commands.includes(m)).length;
  console.log(
    `cdp: protocol ${snap.version} (${sha.slice(0, 7)})${prev ? ` was ${prev.version}` : ' (first snapshot)'}; snapshot ${changed ? 'updated' : 'unchanged'}`,
  );
  console.log(`  domains ${Object.keys(domains).length} (${ext.list.length} reachable via chrome.debugger: ${ext.from})`);
  console.log(
    `  commands ${commands.length}, events ${events.length}; bopbop uses ${usedCmds} commands + ${usedKnown.length - usedCmds} events (${used.length} total)`,
  );
  console.log(
    `  unused commands ${commands.length - usedCmds} (in extension-reachable domains: ${commands.filter((m) => !used.includes(m) && extSet.has(m.split('.')[0])).length})`,
  );
  if (usedGone.length) console.log(`  ! bopbop uses methods not in the protocol: ${usedGone.join(', ')}`);
  if (prev) {
    console.log(
      `  protocol +${proto.added.length} -${proto.removed.length}${proto.added.length ? `: + ${proto.added.join(', ')}` : ''}${proto.removed.length ? ` - ${proto.removed.join(', ')}` : ''}`,
    );
    if (usage.added.length || usage.removed.length) console.log(`  bopbop usage + ${usage.added.join(', ') || '-'} / - ${usage.removed.join(', ') || '-'}`);
  }

  const useful = JSON.parse(readFileSync(join(ROOT, 'tools', 'surface-watch', 'cdp-useful.json'), 'utf8'));
  const usefulUnused = Object.keys(useful).filter((m) => !used.includes(m));
  console.log(`  curated useful (cdp-useful.json) ${Object.keys(useful).length}, unused by bopbop ${usefulUnused.length}`);
  if (noTracker) return;
  const extOf = (m) => (extSet.has(m.split('.')[0]) ? 'yes' : 'no (domain not in chrome.debugger list)');
  const doc = (m) => `https://chromedevtools.github.io/devtools-protocol/tot/${m.split('.')[0]}/#method-${m.split('.')[1]}`;
  const rows = usefulUnused.map((m) => ({
    id: `cdp:${m}`,
    source: 'cdp',
    feature: `${m}: ${useful[m].feature}`,
    evidence: doc(m),
    ext: extOf(m),
    effort: useful[m].effort,
    note: [domains[m.split('.')[0]]?.commands[m.split('.')[1]], useful[m].note].filter(Boolean).join('; '),
  }));
  // New protocol commands since the last snapshot (not deprecated): candidates for a human to rate.
  for (const m of proto.added)
    if (prev && commands.includes(m) && !domains[m.split('.')[0]].commands[m.split('.')[1]].includes('dep'))
      rows.push({
        id: `cdp:${m}`,
        source: 'cdp',
        feature: `${m} (new in protocol ${snap.version})`,
        evidence: doc(m),
        ext: extOf(m),
        date: today(),
      });
  updateTracker(rows);
}

main().catch((e) => {
  console.error('cdp:', e.message);
  process.exit(1);
});
