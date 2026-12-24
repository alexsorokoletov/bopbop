// BBM_BROWSER=android (preview): Chrome on an Android phone, over adb. adb forwards a free local port to Chrome's own
// DevTools socket, so the agent uses the phone's normal Chrome with the user's sign-ins, by plain CDP.
// CDP shows every tab the user has open: ownOnly hides them, so no tool can read, change or close a tab of the user.
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { connectCDP, debuggerUrl, type CDPBrowser } from '../cdp/browser.ts';

const run = promisify(execFile);
const CONNECT_MS = 10_000;

export interface AndroidDevice {
  adb?: string; // path of adb (BBM_ADB)
  serial?: string; // which phone, when several are connected (BBM_ANDROID_SERIAL)
}

/** Runs one adb command on the phone and returns its output. */
export async function adb(args: string[], { adb: path = 'adb', serial }: AndroidDevice = {}): Promise<string> {
  try {
    return (await run(path, [...(serial ? ['-s', serial] : []), ...args], { timeout: 15000 })).stdout.trim();
  } catch (e: any) {
    if (e.code === 'ENOENT') throw new Error('adb not found: install Android platform-tools, or set BBM_ADB to its path', { cause: e });
    const why = String(e.stderr || e.message).trim();
    if (/unauthorized/.test(why)) throw new Error('the phone has not allowed this computer: unlock it and tap Allow USB debugging', { cause: e });
    if (/no devices/.test(why)) throw new Error('no Android phone found: connect it by USB and turn on USB debugging', { cause: e });
    if (/more than one device/.test(why)) throw new Error('several phones are connected: set BBM_ANDROID_SERIAL to one from "adb devices"', { cause: e });
    throw new Error(`adb: ${why}`, { cause: e });
  }
}

/** Opens Chrome on the phone and connects to it. */
export async function connectAndroid(device: AndroidDevice = {}): Promise<CDPBrowser> {
  const port = await adb(['forward', 'tcp:0', 'localabstract:chrome_devtools_remote'], device);
  let dropped: Promise<unknown> | undefined;
  const drop = () => (dropped ||= adb(['forward', '--remove', `tcp:${port}`], device).catch(() => {}));
  try {
    // Chrome opens its DevTools socket only while it runs
    await adb(['shell', 'monkey', '-p', 'com.android.chrome', '-c', 'android.intent.category.LAUNCHER', '1'], device);
    const wsUrl = await waitForChrome(`http://127.0.0.1:${port}`);
    const browser = await connectCDP(wsUrl, { ownOnly: true, onClose: drop });
    browser.touch = true;
    browser.localFiles = false;
    browser.conn.on('close', () => void drop()); // the connection dropped without close()
    return browser;
  } catch (e) {
    await drop();
    throw e;
  }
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
