// Which browser and which mode: one set of settings for Chrome and Firefox.
//   BBM_BROWSER = chrome (default) | firefox | android (Chrome on a phone, over adb; it has no modes)
//   BBM_MODE    = extension (default) | launch | connect ("attach" is the same as connect)
//   connect: Chrome takes BBM_CDP_URL, Firefox takes BBM_FIREFOX_BIDI (the --remote-debugging-port number)
//   BBM_HEADLESS = 1 | 0 (launch mode; default: Chrome without a window, Firefox with one)
// The command-line flags (parseCli) set the same variables. A wrong value, or a setting for the other browser,
// stops the server with the fix: a typo must never quietly start a different browser.
import { parseBidiPort } from './firefox/attach.ts';

export type BrowserName = 'chrome' | 'firefox' | 'android';
type BrowserMode = 'extension' | 'launch' | 'connect';

export interface BrowserChoice {
  browser: BrowserName;
  mode: BrowserMode;
  cdpUrl?: string; // Chrome, connect mode
  bidiPort?: number; // Firefox, connect mode
  android?: { adb?: string; serial?: string }; // Android: the adb program and the phone
  xpi?: string; // Firefox, launch mode: the add-on package to install
  headless: boolean; // launch mode
  warnings: string[]; // settings that are ignored: log them
}

type Env = Record<string, string | undefined>;

const BROWSERS: BrowserName[] = ['chrome', 'firefox', 'android'];
const MODES: BrowserMode[] = ['extension', 'launch', 'connect'];
const FIREFOX_ONLY = ['BBM_FIREFOX_LAUNCH', 'BBM_FIREFOX_BIDI', 'BBM_FIREFOX_XPI', 'BBM_FF_XPI'];
const CHROME_LAUNCH_ONLY = ['BBM_CHROME', 'BBM_CHROME_ARGS'];
const DEFAULT_CDP_URL = 'http://127.0.0.1:9222';

const value = (env: Env, name: string) => {
  const v = env[name]?.trim();
  return v ? v : undefined;
};

/** "A is" / "A, B are": the settings named in a message. */
const named = (names: string[]) => `${names.join(', ')} ${names.length > 1 ? 'are' : 'is'}`;

function oneOf<T extends string>(name: string, raw: string | undefined, valid: T[], alias: Record<string, T> = {}): T | undefined {
  if (raw === undefined) return undefined;
  const v = raw.toLowerCase();
  const found = (valid as string[]).includes(v) ? (v as T) : alias[v];
  if (!found) throw new Error(`${name}=${JSON.stringify(raw)} is not valid: use ${valid.join(', ')}`);
  return found;
}

/** The browser and mode the settings ask for. Throws a one-line fix for a wrong or conflicting setting. */
export function resolveBrowser(env: Env = process.env): BrowserChoice {
  const browser = oneOf('BBM_BROWSER', value(env, 'BBM_BROWSER'), BROWSERS) ?? 'chrome';
  const asked = oneOf('BBM_MODE', value(env, 'BBM_MODE'), MODES, { attach: 'connect' });
  const headlessRaw = value(env, 'BBM_HEADLESS');
  if (headlessRaw !== undefined && headlessRaw !== '0' && headlessRaw !== '1')
    throw new Error(`BBM_HEADLESS=${JSON.stringify(headlessRaw)} is not valid: use 1 (no window) or 0 (a window)`);
  const warnings: string[] = [];

  if (browser === 'android') {
    const other = ['BBM_MODE', 'BBM_HEADLESS', 'BBM_CDP_URL', ...FIREFOX_ONLY, ...CHROME_LAUNCH_ONLY].filter((n) => value(env, n) !== undefined);
    if (other.length)
      throw new Error(`${named(other)} not for Android (it always uses Chrome on the phone, over adb): unset ${other.length > 1 ? 'them' : 'it'}`);
    return { browser, mode: 'connect', android: { adb: value(env, 'BBM_ADB'), serial: value(env, 'BBM_ANDROID_SERIAL') }, headless: false, warnings };
  }

  if (browser === 'chrome') {
    const firefoxOnly = FIREFOX_ONLY.filter((n) => value(env, n) !== undefined);
    if (firefoxOnly.length) throw new Error(`${named(firefoxOnly)} for Firefox: set BBM_BROWSER=firefox, or unset it`);
    const mode = asked ?? 'extension';
    return {
      browser,
      mode,
      ...(mode === 'connect' ? { cdpUrl: value(env, 'BBM_CDP_URL') ?? DEFAULT_CDP_URL } : {}),
      headless: headlessRaw !== '0',
      warnings,
    };
  }

  if (value(env, 'BBM_CDP_URL') !== undefined)
    throw new Error("BBM_CDP_URL is for Chrome: Firefox connects with BBM_FIREFOX_BIDI=<port> (Firefox's --remote-debugging-port)");
  const ignored = CHROME_LAUNCH_ONLY.filter((n) => value(env, n) !== undefined);
  if (ignored.length) warnings.push(`${named(ignored)} for Chrome: ignored in Firefox mode`);

  // The first Firefox settings: BBM_FIREFOX_LAUNCH=1 (launch) and BBM_FIREFOX_BIDI alone (connect).
  const legacyLaunch = value(env, 'BBM_FIREFOX_LAUNCH') === '1';
  const bidi = value(env, 'BBM_FIREFOX_BIDI');
  if (asked && asked !== 'launch' && legacyLaunch) throw new Error(`BBM_FIREFOX_LAUNCH=1 disagrees with BBM_MODE=${asked}: unset one of them`);
  if (asked && asked !== 'connect' && bidi) throw new Error(`BBM_FIREFOX_BIDI is for connect mode and disagrees with BBM_MODE=${asked}: unset one of them`);
  const mode: BrowserMode = asked ?? (legacyLaunch ? 'launch' : bidi ? 'connect' : 'extension');
  if (mode === 'launch' && bidi) warnings.push('BBM_FIREFOX_BIDI is ignored: launch mode starts its own Firefox');
  if (mode === 'connect' && !bidi)
    throw new Error("Firefox connect mode needs BBM_FIREFOX_BIDI=<port>: the port of Firefox's --remote-debugging-port (for example 9222)");
  const xpi = value(env, 'BBM_FIREFOX_XPI') ?? value(env, 'BBM_FF_XPI');
  return {
    browser,
    mode,
    ...(mode === 'connect' ? { bidiPort: parseBidiPort(bidi!) } : {}),
    ...(xpi ? { xpi } : {}),
    headless: headlessRaw === '1',
    warnings,
  };
}

export const USAGE = `Usage: bopbop [doctor] [options]
  (no command)              start the MCP server on stdio
  doctor                    check that the extension or add-on is installed and pairs

Options (each sets the environment variable in brackets):
  --browser chrome|firefox|android
                            the browser (BBM_BROWSER; default chrome). android: Chrome on a phone, over adb
  --mode extension|launch|connect
                            (BBM_MODE; default extension: your own browser, through the bopbop extension)
  --launch                  same as --mode launch: a separate browser with a temporary profile
  --connect <address>       same as --mode connect: a browser you started with remote debugging.
                            Chrome: the DevTools URL (BBM_CDP_URL, default ${DEFAULT_CDP_URL})
                            Firefox: the --remote-debugging-port number (BBM_FIREFOX_BIDI)
  --headless, --headed      launch mode: without or with a window (BBM_HEADLESS=1 or 0)
  -h, --help                show this help`;

const usageError = (message: string) => new Error(`${message}\n\n${USAGE}`);

/** The command and the environment variables that the flags set (flags win over the environment). */
export function parseCli(argv: string[], env: Env = process.env): { command: 'serve' | 'doctor' | 'help'; env: Env } {
  const out: Env = {};
  let command: 'serve' | 'doctor' | 'help' = 'serve';
  let connect: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const eq = arg.indexOf('=');
    const [flag, inline] = arg.startsWith('--') && eq > 0 ? [arg.slice(0, eq), arg.slice(eq + 1)] : [arg, undefined];
    const next = () => {
      const v = inline ?? argv[++i];
      if (v === undefined || v === '' || (inline === undefined && v.startsWith('--'))) throw usageError(`${flag} needs a value`);
      return v;
    };
    switch (flag) {
      case 'doctor':
        if (i === 0) command = 'doctor';
        else throw usageError(`unknown command "${arg}"`);
        break;
      case '-h':
      case '--help':
        command = 'help';
        break;
      case '--browser':
        out.BBM_BROWSER = next();
        break;
      case '--mode':
        out.BBM_MODE = next();
        break;
      case '--launch':
        out.BBM_MODE = 'launch';
        break;
      case '--connect':
        out.BBM_MODE = 'connect';
        connect = next();
        break;
      case '--headless':
        out.BBM_HEADLESS = '1';
        break;
      case '--headed':
        out.BBM_HEADLESS = '0';
        break;
      default:
        throw usageError(arg.startsWith('-') ? `unknown option ${arg}` : `unknown command "${arg}"`);
    }
  }
  if (connect !== undefined) {
    const firefox = (out.BBM_BROWSER ?? env.BBM_BROWSER ?? '').trim().toLowerCase() === 'firefox';
    out[firefox ? 'BBM_FIREFOX_BIDI' : 'BBM_CDP_URL'] = connect;
  }
  return { command, env: out };
}
