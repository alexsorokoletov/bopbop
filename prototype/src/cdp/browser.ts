// Browser-level CDP wrapper: tab list, create/close/activate, attach.
// Works the same over a direct CDP WebSocket and over the extension relay,
// because the relay emulates the Target.* domain with chrome.tabs + chrome.debugger.

import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { existsSync, readdirSync } from 'node:fs';
import { tmpdir, homedir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { checkCall, outsideCall } from '../call.ts';
import { CDPConnection, webSocketTransport, type Json } from './connection.ts';

export interface TargetInfo {
  targetId: string;
  type: string;
  url: string;
  title: string;
  openerId?: string;
  attached?: boolean;
  [k: string]: Json;
}

export class CDPBrowser {
  conn: CDPConnection;
  targets: Map<string, TargetInfo>;
  listeners: { created: Set<(t: TargetInfo) => void>; destroyed: Set<(id: string) => void>; changed: Set<(t: TargetInfo) => void> };
  _onClose?: () => unknown;
  process?: ChildProcess;
  extensionId?: string;
  port?: number;
  mode?: string;
  relay?: unknown; // extension mode: the RelayServer this link came from
  touch = false; // a phone: click with a finger tap, not with mouse events
  localFiles = true; // false: the browser cannot read files of this computer by path (upload sends their contents)
  wsUrl?: string; // launch mode: the browser's DevTools endpoint (tests connect a second client to it)

  /** The ids of the session's tabs, when it must see only those: other tabs are not listed, and a command for one is
   *  refused. The caller keeps the set, so the session has its tabs again after a dropped connection. */
  #own?: Set<string>;
  #creating = new Set<Promise<string>>(); // tabs asked for, whose id is not known yet

  constructor(conn: CDPConnection, { onClose, own }: { onClose?: () => unknown; own?: Set<string> } = {}) {
    this.#own = own;
    this.conn = conn;
    this.targets = new Map(); // targetId -> {targetId, url, title, openerId, type}
    this.listeners = { created: new Set(), destroyed: new Set(), changed: new Set() };
    this._onClose = onClose;
  }

  /** A page of this session: any page, or with #own a tab it opened or one that such a tab opened. */
  #accepts(t: TargetInfo): boolean {
    if (t.type !== 'page') return false;
    if (!this.#own || this.#own.has(t.targetId)) return true;
    if (!t.openerId || !this.#own.has(t.openerId)) return false;
    this.#own.add(t.targetId);
    return true;
  }

  /** The session sees only its own tabs. */
  get ownOnly() {
    return !!this.#own;
  }

  #checkOwn(targetId: string) {
    if (this.#own && !this.#own.has(targetId)) throw new Error('not a tab of this session');
  }

  async init() {
    this.conn.on('Target.targetCreated', ({ targetInfo: t }) => {
      if (!this.#accepts(t)) return;
      this.targets.set(t.targetId, t);
      for (const fn of this.listeners.created) fn(t);
    });
    this.conn.on('Target.targetInfoChanged', ({ targetInfo: t }) => {
      if (!this.targets.has(t.targetId)) return;
      this.targets.set(t.targetId, t);
      for (const fn of this.listeners.changed) fn(t);
    });
    this.conn.on('Target.targetDestroyed', ({ targetId }) => {
      this.#own?.delete(targetId);
      if (!this.targets.delete(targetId)) return;
      for (const fn of this.listeners.destroyed) fn(targetId);
    });
    await this.conn.send('Target.setDiscoverTargets', { discover: true });
    const { targetInfos } = await this.conn.send('Target.getTargets');
    // a popup can be listed before the tab that opened it: look again until no more are found
    let found: number;
    do {
      found = this.targets.size;
      for (const t of targetInfos as TargetInfo[]) if (this.#accepts(t)) this.targets.set(t.targetId, t);
    } while (this.targets.size > found);
    for (const id of this.#own ?? []) if (!this.targets.has(id)) this.#own!.delete(id); // closed while we were not connected
  }

  onTabCreated(fn: (t: TargetInfo) => void) {
    this.listeners.created.add(fn);
  }
  onTabDestroyed(fn: (id: string) => void) {
    this.listeners.destroyed.add(fn);
  }
  onTabChanged(fn: (t: TargetInfo) => void) {
    this.listeners.changed.add(fn);
  }

  listTabs() {
    return [...this.targets.values()].filter((t) => !t.url.startsWith('devtools://') && !t.url.startsWith('chrome-extension://'));
  }

  async createTab(url = 'about:blank', { background = false, newWindow = false } = {}): Promise<string> {
    checkCall('opening a tab');
    // outside the call: a reply after its deadline must still record that the tab is ours, or nobody could close it
    const creating = outsideCall(async () => {
      const { targetId } = await this.conn.send('Target.createTarget', { url, background, ...(newWindow ? { newWindow } : {}) });
      if (this.#own) {
        // its targetCreated event came before this reply and was not accepted; targetInfoChanged fills in the rest
        this.#own.add(targetId);
        this.targets.set(targetId, { targetId, type: 'page', url, title: '' });
      }
      return targetId as string;
    });
    this.#creating.add(creating);
    return creating.finally(() => this.#creating.delete(creating));
  }

  async closeTab(targetId: string) {
    this.#checkOwn(targetId);
    return this.conn.send('Target.closeTarget', { targetId });
  }
  async activateTab(targetId: string) {
    this.#checkOwn(targetId);
    return this.conn.send('Target.activateTarget', { targetId });
  }

  async attach(targetId: string) {
    this.#checkOwn(targetId);
    const { sessionId } = await this.conn.send('Target.attachToTarget', { targetId, flatten: true });
    return this.conn.session(sessionId);
  }

  /** Extension relay: release the debugger of a tab (the infobar goes away); attach() takes it back. */
  async detach(targetId: string) {
    this.#checkOwn(targetId);
    return this.conn.send('Target.detachFromTarget', { targetId });
  }

  async close() {
    // the session's tabs close with it, also those that open right now; the user's tabs stay as they were.
    // At most 1 s: the cleanup below must always run
    if (this.#own) {
      const ids = [...this.#own, ...this.#creating];
      await Promise.race([Promise.allSettled(ids.map(async (id) => this.closeTab(await id))), sleep(1000)]);
    }
    try {
      this.conn.close();
    } catch {}
    await this._onClose?.();
  }
}

function findChromium() {
  if (process.env.BBM_CHROME) return process.env.BBM_CHROME;
  // Playwright's Chromium: macOS, Linux and Windows caches, old and new folder names.
  const caches = [join(homedir(), 'Library/Caches/ms-playwright'), join(homedir(), '.cache/ms-playwright')];
  if (process.env.LOCALAPPDATA) caches.push(join(process.env.LOCALAPPDATA, 'ms-playwright'));
  for (const pw of caches) {
    if (!existsSync(pw)) continue;
    const dirs = readdirSync(pw)
      .filter((d) => /^chromium-\d+$/.test(d))
      .sort()
      .reverse();
    for (const d of dirs) {
      for (const rel of [
        'chrome-mac/Chromium.app/Contents/MacOS/Chromium',
        'chrome-mac-arm64/Chromium.app/Contents/MacOS/Chromium',
        // newer Playwright ships Chrome for Testing
        'chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing',
        'chrome-mac-x64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing',
        'chrome-linux64/chrome',
        'chrome-linux/chrome',
        'chrome-win64/chrome.exe',
        'chrome-win/chrome.exe',
      ]) {
        if (existsSync(join(pw, d, rel))) return join(pw, d, rel);
      }
    }
  }
  const mac = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
  if (existsSync(mac)) return mac;
  throw new Error('No Chromium found; set BBM_CHROME');
}

/** Launch a fresh Chromium with a temp profile. */
const QUIET_PREFS = {
  autofill: { profile_enabled: false, credit_card_enabled: false },
  credentials_enable_service: false,
  profile: { password_manager_enabled: false },
};

export async function launchChromium({
  headless = true,
  executable = findChromium(),
  args = [] as string[],
  userDataDir,
}: { headless?: boolean; executable?: string; args?: string[]; userDataDir?: string } = {}) {
  const dir = userDataDir || (await mkdtemp(join(tmpdir(), 'bbm-profile-')));
  // A fresh profile: no "Save address / card / password?" bubbles when an agent fills forms (they pop over the
  // user's screen and wait for a click). A given userDataDir is the user's: we leave its settings alone.
  if (!userDataDir) {
    await mkdir(join(dir, 'Default'), { recursive: true });
    // Downloads stay in the throwaway profile, not in the user's Downloads folder.
    const download = { default_directory: join(dir, 'Downloads'), prompt_for_download: false };
    await writeFile(join(dir, 'Default', 'Preferences'), JSON.stringify({ ...QUIET_PREFS, download }));
  }
  const proc = spawn(
    executable,
    [
      '--remote-debugging-port=0',
      `--user-data-dir=${dir}`,
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-search-engine-choice-screen',
      '--disable-features=Translate,MediaRouter,CalculateNativeWinOcclusion',
      '--password-store=basic',
      '--use-mock-keychain',
      // keep background/occluded tabs rendering, else input acks wait seconds for a frame
      '--disable-backgrounding-occluded-windows',
      '--disable-renderer-backgrounding',
      '--disable-background-timer-throttling',
      ...(headless ? ['--headless=new'] : []),
      // extra flags, e.g. BBM_CHROME_ARGS=--no-sandbox in CI containers where the sandbox cannot start
      ...(process.env.BBM_CHROME_ARGS?.split(/\s+/).filter(Boolean) ?? []),
      ...args,
      'about:blank',
    ],
    { stdio: ['ignore', 'ignore', 'pipe'] },
  );
  let stderr = '';
  proc.stderr.on('data', (d) => {
    stderr += d;
    if (stderr.length > 20000) stderr = stderr.slice(-10000);
  });
  const portFile = join(dir, 'DevToolsActivePort');
  const t0 = Date.now();
  let wsUrl: string | undefined;
  while (!wsUrl) {
    if (proc.exitCode !== null) throw new Error(`Chromium exited: ${stderr.slice(-2000)}`);
    if (Date.now() - t0 > 20000) {
      proc.kill();
      throw new Error(`Chromium launch timeout: ${stderr.slice(-1500)}`);
    }
    try {
      const [port, path] = (await readFile(portFile, 'utf8')).trim().split('\n');
      if (port && path) wsUrl = `ws://127.0.0.1:${port}${path}`;
    } catch {}
    if (!wsUrl) await new Promise((r) => setTimeout(r, 50));
  }
  const conn = new CDPConnection(await webSocketTransport(wsUrl));
  const browser = new CDPBrowser(conn, {
    onClose: async () => {
      proc.kill();
      await new Promise<void>((r) => (proc.exitCode !== null ? r() : proc.once('exit', () => r())));
      if (!userDataDir) await rm(dir, { recursive: true, force: true }).catch(() => {});
    },
  });
  await browser.init();
  browser.process = proc;
  browser.wsUrl = wsUrl;
  return browser;
}

/** The browser's DevTools WebSocket address, from http://host:port. */
export async function debuggerUrl(endpoint: string, timeoutMs = 10_000): Promise<string> {
  const res = await fetch(new URL('/json/version', endpoint), { signal: AbortSignal.timeout(timeoutMs) });
  return ((await res.json()) as { webSocketDebuggerUrl: string }).webSocketDebuggerUrl;
}

/** Connect to a running browser: http://host:port or ws://... timeoutMs: for the connection and its first commands. */
export async function connectCDP(endpoint: string, { own, onClose, timeoutMs }: { own?: Set<string>; onClose?: () => unknown; timeoutMs?: number } = {}) {
  const wsUrl = endpoint.startsWith('http') ? await debuggerUrl(endpoint) : endpoint;
  const giveUp = new AbortController();
  const timer = timeoutMs && setTimeout(() => giveUp.abort(new Error('the browser did not finish connecting')), timeoutMs);
  try {
    const browser = new CDPBrowser(new CDPConnection(await webSocketTransport(wsUrl, giveUp.signal)), { own, onClose });
    await browser.init();
    return browser;
  } catch (e) {
    throw giveUp.signal.aborted ? giveUp.signal.reason : e;
  } finally {
    clearTimeout(timer);
  }
}
