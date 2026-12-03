#!/usr/bin/env node
// Claude in Chrome surface: tool names + parameter schemas.
// Default: start the stdio MCP server that Claude Code itself runs for Claude in Chrome
// (`claude --claude-in-chrome-mcp`, found in the Claude Code binary) and call tools/list. No agent, no browser needed.
// Fallback: --from <file.json> with a tools/list result or an array of { name, inputSchema | input_schema }
// (e.g. a dump an agent writes from its own mcp__claude-in-chrome__* tool definitions).
// Writes surface/cic.json, prints the diff, appends tracker rows for tools not mapped in equivalents.json.
// Usage: node tools/surface-watch/cic.mjs [--from dump.json] [--no-tracker]   (CLAUDE_BIN overrides `claude`)
import { execFileSync, spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { diffTools, equivalents, normalizeTools, previousSnapshot, printToolDiff, updateTracker, writeSnapshot } from './lib.mjs';

const BIN = process.env.CLAUDE_BIN || 'claude';
const PREFIX = 'mcp__claude-in-chrome__';

function listViaServer() {
  return new Promise((resolve, reject) => {
    const p = spawn(BIN, ['--claude-in-chrome-mcp'], { stdio: ['pipe', 'pipe', 'ignore'] });
    const timer = setTimeout(() => (p.kill(), reject(new Error('no tools/list answer in 20 s'))), 20000);
    let buf = '';
    let info = null;
    p.on('error', reject);
    p.stdout.on('data', (d) => {
      buf += d;
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 1);
        let msg;
        try {
          msg = JSON.parse(line);
        } catch {
          continue;
        }
        if (msg.id === 1) info = msg.result?.serverInfo;
        if (msg.id === 2) {
          clearTimeout(timer);
          p.kill();
          resolve({ info, tools: msg.result?.tools || [] });
        }
      }
    });
    const send = (m) => p.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...m }) + '\n');
    send({
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2025-06-18',
        capabilities: {},
        clientInfo: { name: 'surface-watch', version: '1' },
      },
    });
    send({ method: 'notifications/initialized' });
    send({ id: 2, method: 'tools/list', params: {} });
  });
}

async function main() {
  const fromIdx = process.argv.indexOf('--from');
  let snap;
  if (fromIdx > 0) {
    const file = process.argv[fromIdx + 1];
    snap = {
      source: `agent dump (${file})`,
      claudeVersion: null,
      tools: normalizeTools(JSON.parse(readFileSync(file, 'utf8')), PREFIX),
    };
  } else {
    const claudeVersion = execFileSync(BIN, ['--version'], { encoding: 'utf8' }).trim();
    const { info, tools } = await listViaServer();
    snap = {
      source: `${BIN} --claude-in-chrome-mcp, MCP tools/list`,
      claudeVersion,
      server: info ? `${info.name} ${info.version}` : null,
      tools: normalizeTools(tools, PREFIX),
    };
  }
  if (!Object.keys(snap.tools).length) throw new Error('no tools found');
  const prev = previousSnapshot('cic.json');
  const changed = writeSnapshot('cic.json', snap);
  console.log(
    `cic: ${snap.claudeVersion || snap.source}${prev ? ` (was ${prev.claudeVersion})` : ' (first snapshot)'}, ${Object.keys(snap.tools).length} tools; snapshot ${changed ? 'updated' : 'unchanged'}`,
  );
  printToolDiff('  tools', diffTools(prev?.tools, snap.tools));
  if (process.argv.includes('--no-tracker')) return;
  const eq = equivalents('cic');
  updateTracker(
    Object.entries(snap.tools)
      .filter(([n]) => !eq[n])
      .map(([n, t]) => ({
        id: `cic:${n}`,
        source: 'cic',
        feature: `${n}: ${Object.keys(t.params).join(', ') || 'no params'}`,
        evidence: 'surface/cic.json',
      })),
  );
}

main().catch((e) => {
  console.error('cic:', e.message, '| fallback: node tools/surface-watch/cic.mjs --from <tools.json>');
  process.exit(1);
});
