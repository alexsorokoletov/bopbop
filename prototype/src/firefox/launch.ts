// Shared Firefox setup for the MCP server and the extension harness. BiDi installs the add-on and
// uses its options page just as the user does; the relay still authenticates with its own token.
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, posix, resolve, win32 } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { FirefoxBidi } from './bidi.ts';
import { FIREFOX_EXTENSION_ID } from './native-host.ts';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
// The npm package ships the built add-on next to the server (dist/npm/firefox-extension, see build:npm);
// a source checkout has it in firefox-extension/dist after the add-on build.
const ADDON_DIRS = [fileURLToPath(new URL('../firefox-extension', import.meta.url)), fileURLToPath(new URL('../../firefox-extension/dist', import.meta.url))];

/** An executable name found in PATH, or null. */
function onSystemPath(name: string, env: Record<string, string | undefined>, platform: string): string | null {
  const p = platform === 'win32' ? win32 : posix;
  for (const dir of (env.PATH ?? env.Path ?? '').split(p.delimiter).filter(Boolean)) {
    const full = p.join(dir, name);
    if (existsSync(full)) return full;
  }
  return null;
}

/** The Firefox to launch: FIREFOX, else the usual install place on this platform, else firefox in PATH. */
export function firefoxExecutable({
  env = process.env,
  platform = process.platform,
  exists = existsSync,
  onPath = (name: string) => onSystemPath(name, env, platform),
} = {}): string {
  if (env.FIREFOX) return env.FIREFOX;
  const places =
    platform === 'darwin'
      ? ['/Applications/Firefox.app/Contents/MacOS/firefox']
      : platform === 'win32'
        ? [env.ProgramFiles, env['ProgramFiles(x86)'], env.LOCALAPPDATA && win32.join(env.LOCALAPPDATA, 'Programs')]
            .filter((d): d is string => !!d)
            .map((d) => win32.join(d, 'Mozilla Firefox', 'firefox.exe'))
        : [];
  const found = places.find((p) => exists(p)) ?? onPath(platform === 'win32' ? 'firefox.exe' : 'firefox');
  if (!found) throw new Error('Firefox not found: install Firefox, or set FIREFOX to the path of its executable.');
  return found;
}

/** The first directory that holds a built add-on (manifest.json), or undefined. */
export function firefoxAddonDir(dirs = ADDON_DIRS): string | undefined {
  return dirs.find((d) => existsSync(join(d, 'manifest.json')));
}

export interface FirefoxLaunchOptions {
  dir?: string;
  headless?: boolean;
  keep?: boolean;
  firefox?: string;
  dist?: string;
  xpi?: string;
  prefs?: [string, string | number | boolean][];
  log?: (message: string) => void;
  signal?: AbortSignal;
  /** Tests only (harness.mjs): BiDi may evaluate in the browser UI. Never for a user's browser: the BiDi port has no
   * authentication, so any local process could then run privileged code. */
  systemAccess?: boolean;
  /** Tests only (smoke --attach): Firefox outlives the setup BiDi session, like a user's Firefox with the flag. */
  detach?: boolean;
  /** Tests only: starts the Firefox process (default: child_process.spawn). */
  spawn?: typeof spawn;
}

/** Read complete lines: Firefox can split the endpoint across pipe chunks. */
export function firefoxBidiPort(line: string): number | undefined {
  const match = /WebDriver BiDi listening on (ws:\/\/\S+)/.exec(line);
  if (!match) return undefined;
  const port = Number(new URL(match[1]).port);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid Firefox BiDi port');
  return port;
}

async function waitForPort(ff: ChildProcess): Promise<number> {
  return new Promise((resolve, reject) => {
    const buffers = { stdout: '', stderr: '' };
    let seen = '';
    const cleanup = () => {
      clearTimeout(timer);
      ff.stdout?.off('data', stdout);
      ff.stderr?.off('data', stderr);
      ff.off('error', failed);
      ff.off('exit', exited);
    };
    const failed = (error: Error) => {
      cleanup();
      reject(error);
    };
    const exited = (code: number | null) => failed(new Error(`Firefox exited before starting BiDi (${code}): ${seen.slice(-600)}`));
    const read = (stream: 'stdout' | 'stderr', chunk: Buffer) => {
      seen = (seen + chunk.toString()).slice(-2000);
      buffers[stream] += chunk.toString();
      const lines = buffers[stream].split(/\r?\n/);
      buffers[stream] = lines.pop()!;
      for (const line of lines) {
        try {
          const port = firefoxBidiPort(line);
          if (port) {
            cleanup();
            resolve(port);
            return;
          }
        } catch (error) {
          failed(error as Error);
        }
      }
    };
    const stdout = (chunk: Buffer) => read('stdout', chunk);
    const stderr = (chunk: Buffer) => read('stderr', chunk);
    const timer = setTimeout(() => failed(new Error(`Firefox did not start BiDi: ${seen.slice(-600)}`)), 60000);
    ff.stdout?.on('data', stdout);
    ff.stderr?.on('data', stderr);
    ff.once('error', failed);
    ff.once('exit', exited);
  });
}

/** Launch + install, leaving pairing to the caller so the harness can start its server in between. */
export async function startFirefox({
  dir = tmpdir(),
  headless = process.env.BBM_HEADLESS === '1',
  keep = false,
  firefox = firefoxExecutable(),
  dist = firefoxAddonDir() ?? ADDON_DIRS[0],
  xpi = process.env.BBM_FIREFOX_XPI || process.env.BBM_FF_XPI, // BBM_FF_XPI: the first name
  prefs = [],
  log = (message) => void process.stderr.write(message + '\n'),
  signal,
  systemAccess = false,
  detach = false,
  spawn: spawnProcess = spawn,
  token,
}: FirefoxLaunchOptions & { token?: string } = {}) {
  signal?.throwIfAborted();
  if (!xpi && !existsSync(dist)) throw new Error('Firefox add-on not found; set BBM_FIREFOX_XPI to the path of a Firefox add-on XPI.');
  const profile = mkdtempSync(join(dir, 'bopbop-firefox-'));
  if (token) {
    // Pairing without system access: BiDi may not open moz-extension pages, so the token goes into the add-on's
    // storage file before launch; the profile uses the JSON storage backend (pref below), which reads this file.
    const dataDir = join(profile, 'browser-extension-data', FIREFOX_EXTENSION_ID);
    mkdirSync(dataDir, { recursive: true });
    writeFileSync(join(dataDir, 'storage.js'), JSON.stringify({ token, tokenSource: 'manual' }), { mode: 0o600 });
  }
  const uuid = randomUUID();
  let ff: ChildProcess | undefined;
  let bidi: FirefoxBidi | undefined;
  let closing: Promise<void> | undefined;
  let terminating: Promise<void> | undefined;
  const alive = () => ff?.pid && ff.exitCode === null && ff.signalCode === null;
  const terminate = () =>
    (terminating ||= alive()
      ? new Promise<void>((done) => {
          const proc = ff!;
          const timer = setTimeout(() => {
            if (alive()) proc.kill('SIGKILL');
          }, 1000);
          proc.once('exit', () => {
            clearTimeout(timer);
            done();
          });
          proc.kill('SIGTERM');
        })
      : Promise.resolve());
  const abort = () => {
    void terminate();
    bidi?.close();
  };
  const close = () =>
    (closing ||= (async () => {
      signal?.removeEventListener('abort', abort);
      // kill the process first: no window in which the open, unauthenticated BiDi port outlives bopbop
      await terminate();
      // The process is gone; session.end is unnecessary and must not race its termination.
      bidi?.close();
      if (!keep) rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 });
    })());
  try {
    writeFileSync(
      join(profile, 'user.js'),
      [
        ['browser.shell.checkDefaultBrowser', false],
        ['browser.startup.homepage_override.mstone', 'ignore'],
        ['browser.aboutwelcome.enabled', false],
        ['datareporting.policy.dataSubmissionEnabled', false],
        ['toolkit.telemetry.reportingpolicy.firstRun', false],
        ['browser.tabs.groups.enabled', true],
        ['extensions.webextensions.uuids', JSON.stringify({ [FIREFOX_EXTENSION_ID]: uuid })],
        ['remote.prefs.recommended', false],
        // no app update (and so no self-restart) from bopbop's profile
        ['app.update.disabledForTesting', true],
        // input.setFiles builds File objects in the content process (else "Failed to add file ... InvalidStateError")
        ['dom.file.createInChild', true],
        // a dialog within 3 s of another gets the "prevent more dialogs" variant, which sends no BiDi
        // userPromptOpened event, so it stays open and blocks the tab (confirm -> prompt -> alert chains)
        ['dom.successive_dialog_time_limit', 0],
        // storage.local from browser-extension-data/<id>/storage.js (the pre-written pairing token)
        ...(token ? ([['extensions.webextensions.ExtensionStorageIDB.enabled', false]] as [string, boolean][]) : []),
        ...prefs,
      ]
        .map(([key, value]) => `user_pref(${JSON.stringify(key)}, ${JSON.stringify(value)});`)
        .join('\n') + '\n',
    );
    log(`throwaway profile ${profile}`);
    ff = spawnProcess(firefox, ['--profile', profile, '--no-remote', '--remote-debugging-port=0', ...(headless ? ['--headless'] : []), 'about:blank'], {
      stdio: ['ignore', 'pipe', 'pipe'],
      // never inherit system access from the parent environment; MOZ_HEADLESS because a Firefox that restarts
      // itself (update, profile migration) drops --headless but keeps the environment
      env: { ...process.env, MOZ_REMOTE_ALLOW_SYSTEM_ACCESS: systemAccess ? '1' : undefined, MOZ_HEADLESS: headless ? '1' : undefined },
    });
    signal?.addEventListener('abort', abort, { once: true });
    const port = await waitForPort(ff);
    // Drain subsequent browser output so a full pipe cannot stall Firefox.
    ff.stdout?.resume();
    ff.stderr?.resume();
    bidi = await FirefoxBidi.connect(port);
    signal?.throwIfAborted();
    const client = bidi;
    // the launched Firefox lives only as long as its BiDi session and this process
    if (!detach) client.onClose(() => void terminate());
    const killOnExit = () => {
      if (alive()) ff!.kill('SIGKILL'); // exit listeners cannot wait for graceful shutdown
    };
    process.once('exit', killOnExit);
    ff.once('exit', () => process.off('exit', killOnExit));
    const extensionData = xpi ? { type: 'archivePath' as const, path: resolve(xpi) } : { type: 'path' as const, path: resolve(dist) };
    const { extension: installed } = await client.send('webExtension.install', { extensionData });
    log(`[bopbop] Firefox add-on installed: ${installed}`);

    const evaluate = async (context: string, expression: string) => {
      const result = await client.send('script.evaluate', { target: { context }, expression, awaitPromise: true });
      if (result.type === 'exception') throw new Error(result.exceptionDetails.text);
      return result.result.value;
    };
    const chromeEval = async (expression: string) => {
      const tree = await client.send('browsingContext.getTree', { 'moz:scope': 'chrome' });
      if (!tree.contexts[0]) throw new Error('Firefox browser UI context not found');
      return evaluate(tree.contexts[0].context, expression);
    };
    let optionsContext: string | undefined;
    const optionsEval = (expression: string) => {
      if (!optionsContext) throw new Error('Firefox options page not found');
      return evaluate(optionsContext, expression);
    };
    const pair = async (token: string): Promise<string | undefined> => {
      const url = `moz-extension://${uuid}/options.html`;
      // without system access the token is written to the add-on's storage before launch (see `token`)
      if (!systemAccess) return undefined;
      await chromeEval(
        `(() => { const t = gBrowser.addTab(${JSON.stringify(url)}, { triggeringPrincipal: Services.scriptSecurityManager.getSystemPrincipal() }); gBrowser.selectedTab = t; return 1; })()`,
      );
      for (let i = 0; i < 40 && !optionsContext; i++) {
        await sleep(150);
        optionsContext = (await client.send('browsingContext.getTree', {})).contexts.find((context) => context.url === url)?.context;
      }
      let ready = false;
      for (let i = 0; i < 20 && !ready; i++) {
        ready = !!(await optionsEval(`!!document.getElementById('token')`));
        if (!ready) await sleep(100);
      }
      if (!ready) throw new Error('Firefox pairing form did not load');
      await optionsEval(
        `(() => { const t = document.getElementById('token'); t.focus(); t.value = ${JSON.stringify(token)}; document.getElementById('save').click(); return 1; })()`,
      );
      return optionsContext;
    };
    return { ff, bidi: client, port, installed, uuid, profile, chromeEval, optionsEval, pair, close };
  } catch (error) {
    await close();
    throw error;
  }
}

// Agent tabs open in the background (document.hidden). Firefox runs a background tab's timers at most once a second
// and, with budget throttling, much later: an agent script that awaits setTimeout(100) ten times passed the 30 s eval limit.
// Only bopbop's own launched profile gets these; attach mode cannot change the user's prefs.
const UNTHROTTLED_TIMERS: [string, number | boolean][] = [
  ['dom.min_background_timeout_value', 4],
  ['dom.min_background_timeout_value_without_budget_throttling', 4],
  ['dom.timeout.enable_budget_timer_throttling', false],
];

export async function launchFirefox(token: string, waitForPair: () => Promise<unknown>, opts: FirefoxLaunchOptions = {}) {
  const browser = await startFirefox({ ...opts, token, prefs: [...UNTHROTTLED_TIMERS, ...(opts.prefs ?? [])] });
  let off: (() => void) | undefined;
  const disconnected = new Promise<never>((_, reject) => {
    off = browser.bidi.onClose(() => reject(new Error('Firefox closed while pairing')));
  });
  try {
    await Promise.race([
      (async () => {
        const optionsTab = await browser.pair(token);
        await waitForPair();
        // leave the options page (the only tab: closing it would close the window)
        if (optionsTab) await browser.bidi.send('browsingContext.navigate', { context: optionsTab, url: 'about:blank', wait: 'none' }).catch(() => {});
      })(),
      disconnected,
    ]);
    return browser;
  } catch (error) {
    await browser.close();
    throw error;
  } finally {
    off?.();
  }
}
