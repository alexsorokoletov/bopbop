// Test harness for the Firefox extension: a real Firefox with a THROWAWAY profile, the built add-on, and the real
// bopbop MCP server (BBM_BROWSER=firefox) behind an MCP client. Used by smoke.mjs.
//
// - The profile is a new folder under `dir`; close() removes it (unless keep). Your own Firefox profile and any
//   running Firefox are never touched (--no-remote, own profile, own process).
// - WebDriver BiDi is used for SETUP ONLY, standing in for the user: it installs the add-on (as AMO would), opens the
//   options page from the browser UI and types the pairing token (as a user pastes it). Every tool call goes
//   MCP -> bopbop server -> extension -> page.
import { spawn } from 'node:child_process';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { startFirefox } from '../../src/firefox/launch.ts';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

export const ROOT = fileURLToPath(new URL('..', import.meta.url)); // prototype/firefox-extension/
export const PROTO = join(ROOT, '..');
export const REPO = join(PROTO, '..');
export const EXT_ID = 'bopbop@bopbop.dev';
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export async function buildExtension() {
  await new Promise((res, rej) =>
    // build output goes to stderr: mcp-proxy.mjs speaks MCP on stdout
    spawn(process.execPath, [join(ROOT, 'scripts/build.mjs')], { stdio: ['ignore', 2, 2] }).on('exit', (c) => (c ? rej(new Error('build failed')) : res())),
  );
  return join(ROOT, 'dist');
}

/** Start only MCP; in BiDi mode the server owns Firefox, installation and pairing. */
async function connectServer({ serverEnv = {}, log = console.log, clientName = 'bopbop-firefox-harness' } = {}) {
  const token = randomBytes(24).toString('hex');
  const stderr = [];
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [join(PROTO, 'src/server.ts')],
    cwd: PROTO,
    env: { ...process.env, BBM_BROWSER: 'firefox', BBM_RELAY_TOKEN: token, BBM_NATIVE_HOST: '0', BBM_CALL_TIMEOUT_MS: '60000', ...serverEnv },
    stderr: 'pipe',
  });
  transport.stderr?.on('data', (d) => {
    for (const l of String(d).split('\n').filter(Boolean)) {
      stderr.push(l);
      log(`server: ${l}`);
    }
  });
  const client = new Client({ name: clientName, version: '0.0.0' });
  try {
    await client.connect(transport);
  } catch (error) {
    await client.close().catch(() => {});
    throw error;
  }
  const call = async (name, a = {}) => {
    const t0 = Date.now();
    const r = await client.callTool({ name, arguments: a });
    const text = r.content
      .filter((c) => c.type === 'text')
      .map((c) => c.text)
      .join('\n');
    log(`tool ${name} ${JSON.stringify(a)} -> ${r.isError ? `ERROR ${text.slice(0, 300)} ` : ''}${Date.now() - t0} ms`);
    return { ...r, text };
  };
  return { client, call, stderr, token: serverEnv.BBM_RELAY_TOKEN || token, close: () => client.close() };
}

async function pairingResult(server) {
  for (let i = 0; i < 40 && !server.stderr.some((l) => /Firefox extension paired/.test(l)); i++) await sleep(250);
  return {
    paired: server.stderr.some((l) => /Firefox extension paired/.test(l)),
    build: server.stderr.find((l) => /extension build/.test(l)),
  };
}

/** Server-launched BiDi smoke: never starts a second browser or opens a second BiDi session. */
export async function launchServer({ log = console.log, serverEnv = {}, build = true, clientName } = {}) {
  if (build) await buildExtension();
  const server = await connectServer({ log, clientName, serverEnv: { ...serverEnv, BBM_MODE: 'launch', BBM_HEADLESS: '1' } });
  const installed = server.stderr.map((line) => /Firefox add-on installed: (\S+)/.exec(line)?.[1]).find(Boolean);
  return { ...server, installed, ...(await pairingResult(server)) };
}

/** Connect mode (BBM_MODE=connect + BBM_FIREFOX_BIDI): a "user's" Firefox started with the BiDi port, then the server attaches to it.
 * Its profile lacks the two prefs the launched profile sets (dom.file.createInChild, dom.successive_dialog_time_limit=0),
 * as a user's profile does. close() stops the server first, then that Firefox. */
export async function attachServer({ log = console.log, serverEnv = {}, build = true } = {}) {
  const dist = build ? await buildExtension() : join(ROOT, 'dist');
  const token = randomBytes(24).toString('hex');
  const browser = await startFirefox({
    headless: true,
    log,
    dist,
    token,
    detach: true,
    prefs: [
      ['dom.file.createInChild', false],
      ['dom.successive_dialog_time_limit', 3],
    ],
  });
  await browser.bidi.end(); // the setup session ends; the port stays open, as with a user's --remote-debugging-port
  const start = (env = {}) =>
    connectServer({ log, serverEnv: { ...serverEnv, BBM_RELAY_TOKEN: token, BBM_MODE: 'connect', BBM_FIREFOX_BIDI: String(browser.port), ...env } });
  let server;
  try {
    server = await start();
    return {
      ...server,
      installed: browser.installed,
      ...(await pairingResult(server)),
      port: browser.port,
      firefoxAlive: () => browser.ff.exitCode === null && browser.ff.signalCode === null,
      start,
      stopServer: () => server.close(),
      close: async () => {
        await server.close().catch(() => {});
        await browser.close();
      },
    };
  } catch (error) {
    await browser.close();
    throw error;
  }
}

/** Starts Firefox + the server, installs the add-on, pairs. Returns { call, bidi, chromeEval, ff, close, stderr }. */
export async function launch({
  dir,
  headed = false,
  keep = false,
  log = console.log,
  serverEnv = {},
  prefs = [],
  firefox,
  clientName = 'bopbop-firefox-harness',
  build = true, // false: use dist/ as it is (parallel launches must not rebuild it at the same time)
} = {}) {
  const dist = build ? await buildExtension() : join(ROOT, 'dist');
  // systemAccess: tests only (throwaway profile); it opens the options page from the browser UI, as a user would
  const browser = await startFirefox({ dir, headless: !headed, keep, log, prefs, firefox, dist, systemAccess: true });
  let server;
  const close = async () => {
    await server?.close().catch(() => {});
    await browser.close();
  };
  try {
    server = await connectServer({ log, serverEnv, clientName });
    await browser.pair(server.token);
    return {
      ...server,
      ...browser,
      ...(await pairingResult(server)),
      bidi: (method, params = {}) => browser.bidi.send(method, params),
      close,
    };
  } catch (error) {
    await close();
    throw error;
  }
}
