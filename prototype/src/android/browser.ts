// BBM_BROWSER=android (preview): Chrome on an Android phone, over adb. adb forwards a free local port to Chrome's own
// DevTools socket, so the agent uses the phone's normal Chrome with the user's sign-ins, by plain CDP.
// CDP shows every tab the user has open: `own` hides them, so no tool can read, change or close a tab of the user.
import { execFile, execFileSync } from 'node:child_process';
import { createServer, type AddressInfo } from 'node:net';
import { promisify } from 'node:util';
import { connectCDP, debuggerUrl, type CDPBrowser } from '../cdp/browser.ts';

const run = promisify(execFile);
const CONNECT_MS = 10_000;

export interface AndroidDevice {
  adb?: string; // path of adb (BBM_ADB)
  serial?: string; // which phone, when several are connected (BBM_ANDROID_SERIAL)
}

const onDevice = (args: string[], serial?: string) => [...(serial ? ['-s', serial] : []), ...args];

/** Runs one adb command on the phone and returns its output. */
export async function adb(args: string[], { adb: path = 'adb', serial }: AndroidDevice = {}): Promise<string> {
  try {
    return (await run(path, onDevice(args, serial), { timeout: 15000 })).stdout.trim();
  } catch (e) {
    throw adbError(e);
  }
}

/** The same, without giving way to anything else (a signal, a shutdown timer) before it ends. For commands that take no time. */
function adbSync(args: string[], { adb: path = 'adb', serial }: AndroidDevice, timeout: number): string {
  try {
    return execFileSync(path, onDevice(args, serial), { timeout, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  } catch (e) {
    throw adbError(e);
  }
}

function adbError(e: any): Error {
  if (e.code === 'ENOENT') return new Error('adb not found: install Android platform-tools, or set BBM_ADB to its path', { cause: e });
  const why = String(e.stderr || e.message).trim();
  if (/unauthorized/.test(why)) return new Error('the phone has not allowed this computer: unlock it and tap Allow USB debugging', { cause: e });
  if (/no devices/.test(why)) return new Error('no Android phone found: connect it by USB and turn on USB debugging', { cause: e });
  if (/more than one device/.test(why)) return new Error('several phones are connected: set BBM_ANDROID_SERIAL to one from "adb devices"', { cause: e });
  return new Error(`adb: ${why}`, { cause: e });
}

/** Opens Chrome on the phone and connects to it. own: the ids of the session's tabs, kept across connections. */
export async function connectAndroid(device: AndroidDevice = {}, own = new Set<string>()): Promise<CDPBrowser> {
  // Chrome opens its DevTools socket only while it runs. This is also the slow part: it can start the adb server first.
  await adb(['shell', 'monkey', '-p', 'com.android.chrome', '-c', 'android.intent.category.LAUNCHER', '1'], device);
  // The forward belongs to the adb server and outlives us, so it must be removed also when the process exits in the middle
  // of something, or when adb makes it and then fails: we choose the port, so that we know it before adb answers.
  const port = await freePort();
  const remove = ['forward', '--remove', `tcp:${port}`];
  const onExit = () => {
    try {
      adbSync(remove, device, 1000);
    } catch {}
  };
  process.once('exit', onExit);
  let dropped: Promise<unknown> | undefined;
  const disarm = () => process.off('exit', onExit);
  const drop = () =>
    (dropped ||= adb(remove, device).then(disarm, (e) => {
      // The phone is gone, and its forwards with it. After any other error the forward can still be there: the exit tries again.
      if (/not found|no devices/.test(e.cause?.stderr)) disarm();
    }));
  try {
    // Synchronous: no exit can come between the forward and its removal. --no-rebind: never take over a forward of another program.
    adbSync(['forward', '--no-rebind', `tcp:${port}`, 'localabstract:chrome_devtools_remote'], device, 5000);
    const wsUrl = await waitForChrome(`http://127.0.0.1:${port}`);
    const browser = await connectCDP(wsUrl, { own, onClose: drop, timeoutMs: CONNECT_MS });
    browser.touch = true;
    browser.localFiles = false;
    browser.conn.on('close', () => void drop()); // the connection dropped without close()
    return browser;
  } catch (e) {
    if (/cannot (re)?bind/.test((e as any).cause?.stderr)) disarm(); // another program took the port first: not ours to remove
    else await drop();
    throw e;
  }
}

async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  await new Promise((r) => server.close(r));
  return port;
}

async function waitForChrome(endpoint: string): Promise<string> {
  const end = Date.now() + CONNECT_MS;
  for (;;) {
    try {
      return await debuggerUrl(endpoint, Math.max(1, end - Date.now()));
    } catch (e) {
      if (Date.now() >= end) throw new Error('Chrome on the phone does not answer: is Chrome installed and the phone unlocked?', { cause: e });
      await new Promise((r) => setTimeout(r, 100));
    }
  }
}
