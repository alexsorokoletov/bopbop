// `bopbop doctor`: is the relay extension installed once and on, and does it pair with a server on this computer?
// With --browser firefox (or BBM_BROWSER=firefox) it checks the Firefox add-on instead (firefox/doctor.ts).
// Reads the browsers' profile files (read only) and opens a temporary relay for the extension to pair with.
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { browserDataDirs, WEB_STORE_ID } from './native-host.ts';
import { listenRelayAuto, DEFAULT_PORT, SLOTS, TOKEN_FILE } from './relay.ts';
import { packageVersion } from './version.ts';
import { resolveBrowser, type BrowserName } from './browser-mode.ts';
import { androidCheck } from './android/doctor.ts';
import { findFirefoxAddons, firefoxAddonReport, firefoxPairingCheck } from './firefox/doctor.ts';

const STORE_URL = `https://chromewebstore.google.com/detail/${WEB_STORE_ID}`;
const RELAY_NAME = /^(bopbop|better-browser-mcp) relay$/i;
const UNPACKED = 4; // Chrome's location code for "Load unpacked"

export interface FoundExtension {
  browser: string;
  profile: string;
  id: string;
  name: string;
  version: string;
  source: 'store' | 'unpacked' | 'other';
  path?: string;
  on: boolean;
}

const readJson = (file: string): any => {
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
};

/** The relay extensions in every profile of every installed browser. */
export function findExtensions(where: Parameters<typeof browserDataDirs>[0] = {}): FoundExtension[] {
  const found: FoundExtension[] = [];
  for (const { name: browser, dir } of browserDataDirs(where)) {
    const names: Record<string, { name?: string }> = readJson(join(dir, 'Local State'))?.profile?.info_cache || {};
    let profiles: string[] = [];
    try {
      profiles = readdirSync(dir).filter((p) => existsSync(join(dir, p, 'Preferences')) || existsSync(join(dir, p, 'Secure Preferences')));
    } catch {}
    for (const profile of profiles.sort()) {
      // Chrome keeps extension settings in Secure Preferences, some builds in Preferences: Secure wins.
      const settings = {
        ...readJson(join(dir, profile, 'Preferences'))?.extensions?.settings,
        ...readJson(join(dir, profile, 'Secure Preferences'))?.extensions?.settings,
      };
      for (const [id, s] of Object.entries<any>(settings)) {
        const unpacked = s?.location === UNPACKED;
        // An unpacked extension's settings often have no manifest: read it from its folder.
        const manifest = s?.manifest?.name ? s.manifest : unpacked && s.path ? readJson(join(s.path, 'manifest.json')) || {} : s?.manifest || {};
        if (id !== WEB_STORE_ID && !RELAY_NAME.test(manifest.name || '')) continue;
        const reasons = s.disable_reasons;
        const off = (Array.isArray(reasons) ? reasons.length > 0 : reasons > 0) || s.state === 0;
        const label = names[profile]?.name;
        found.push({
          browser,
          profile: label && label !== profile ? `${profile} (${label})` : profile,
          id,
          name: manifest.name || 'bopbop relay',
          version: manifest.version || '?',
          source: id === WEB_STORE_ID ? 'store' : unpacked ? 'unpacked' : 'other',
          ...(unpacked ? { path: s.path } : {}),
          on: !off,
        });
      }
    }
  }
  return found;
}

/** ✔/⚠/✖ lines for the extensions found; ok is false when none can pair or two compete. */
export function extensionReport(found: FoundExtension[]): { lines: string[]; ok: boolean } {
  if (!found.length)
    return { ok: false, lines: [`✖ no bopbop relay extension found in Chrome, Edge, Brave, Chromium or Vivaldi: install it from ${STORE_URL}`] };
  const lines: string[] = [];
  let ok = true;
  for (const f of found) {
    const from = f.source === 'store' ? 'from the Chrome Web Store' : f.source === 'unpacked' ? `unpacked from ${f.path}` : `id ${f.id}`;
    lines.push(`${f.on ? '✔' : '·'} ${f.browser} / ${f.profile}: ${f.name} ${f.version} ${from}, ${f.on ? 'on' : 'off'}`);
    if (f.on && !/^bopbop/i.test(f.name)) lines.push(`  ⚠ "${f.name}" is an old build: update it (${STORE_URL})`);
  }
  const perProfile = new Map<string, FoundExtension[]>();
  for (const f of found.filter((f) => f.on)) perProfile.set(`${f.browser} / ${f.profile}`, [...(perProfile.get(`${f.browser} / ${f.profile}`) || []), f]);
  for (const [where, on] of perProfile) {
    if (on.length < 2) continue;
    ok = false;
    lines.push(
      `✖ ${where}: ${on.length} bopbop relays are on: they compete for the same server. Keep one on at chrome://extensions (remove the unpacked one unless you develop bopbop)`,
    );
  }
  if (!perProfile.size) {
    ok = false;
    lines.push('✖ every bopbop relay found is off: turn it on at chrome://extensions');
  }
  if (perProfile.size > 1) lines.push(`⚠ relays are on in ${perProfile.size} profiles: a session pairs with the first one that connects`);
  return { ok, lines };
}

/** Opens a temporary relay on the first free slot and waits for the extension to pair with it. */
export async function pairingCheck({
  basePort = DEFAULT_PORT,
  slots = SLOTS,
  token,
  waitMs = 15000,
}: { basePort?: number; slots?: number; token?: string; waitMs?: number } = {}): Promise<{ lines: string[]; ok: boolean }> {
  const log: string[] = [];
  const lines: string[] = [];
  let relay;
  try {
    relay = await listenRelayAuto({ basePort, slots, token, log: (m) => log.push(m) });
  } catch (e: any) {
    return { ok: false, lines: [`✖ ${e.message}`] };
  }
  if (relay.port > basePort) lines.push(`· other bopbop sessions use ${relay.port - 1 > basePort ? `${basePort}-${relay.port - 1}` : basePort}`);
  try {
    await relay.browser({ timeoutMs: waitMs });
    const build = log.map((m) => /extension build: (.*)$/.exec(m)?.[1]).find(Boolean) || 'unreported';
    lines.push(`✔ the extension paired on port ${relay.port}, build ${build}`);
    return { ok: true, lines };
  } catch {
    const secs = Math.max(1, Math.round(waitMs / 1000));
    if (log.some((m) => m.includes('pairing failed')))
      lines.push(
        `✖ the extension connected but has a different token: open the extension's options page and paste the token from ${TOKEN_FILE} (or remove the token there and restart the agent: it then pairs by itself)`,
      );
    else
      lines.push(
        `✖ the extension did not connect in ${secs} s: is the browser open and the extension on? A session with ${slots} busy slots can also block it. Then restart the agent`,
      );
    return { ok: false, lines };
  } finally {
    await relay.close();
  }
}

/** The ports the server would use: BBM_RELAY_PORT pins one, else the default slots. */
export function pairingRange(env: Record<string, string | undefined> = process.env): { basePort: number; slots: number } {
  const pinned = Number(env.BBM_RELAY_PORT);
  return pinned > 0 ? { basePort: pinned, slots: 1 } : { basePort: DEFAULT_PORT, slots: SLOTS };
}

type Report = { lines: string[]; ok: boolean };
interface DoctorChecks {
  chrome: () => Report;
  chromePair: () => Promise<Report>;
  firefox: () => Report;
  firefoxPair: () => Promise<Report>;
  firefoxFound: () => boolean;
  android: () => Promise<Report>;
}

const LIVE_CHECKS: DoctorChecks = {
  chrome: () => extensionReport(findExtensions()),
  chromePair: () => pairingCheck({ token: process.env.BBM_RELAY_TOKEN, ...pairingRange() }),
  firefox: () => firefoxAddonReport(findFirefoxAddons()),
  firefoxPair: () => firefoxPairingCheck({ token: process.env.BBM_RELAY_TOKEN, ...firefoxPairingRange() }),
  firefoxFound: () => findFirefoxAddons().length > 0,
  android: () => androidCheck(resolveBrowser().android ?? {}),
};

/** BBM_RELAY_PORT pins one Firefox relay port too, else the default Firefox slots. */
const firefoxPairingRange = () => (Number(process.env.BBM_RELAY_PORT) > 0 ? pairingRange() : {});

/** Prints the report for the browser in use (BBM_BROWSER or --browser); returns the exit code (1 when a check failed). */
export async function runDoctor(
  write: (s: string) => void = (s) => process.stdout.write(s + '\n'),
  { browser = resolveBrowser().browser, checks = LIVE_CHECKS }: { browser?: BrowserName; checks?: DoctorChecks } = {},
): Promise<number> {
  if (browser === 'android') {
    write(`bopbop doctor ${packageVersion()} (Android)\n`);
    const phone = await checks.android();
    for (const l of phone.lines) write(`  ${l}`);
    write(phone.ok ? '\nAll good.' : '\nFix the ✖ line above, then run npx bopbop doctor --browser android again.');
    return phone.ok ? 0 : 1;
  }
  const firefox = browser === 'firefox';
  write(`bopbop doctor ${packageVersion()}${firefox ? ' (Firefox)' : ''}\n`);
  write(firefox ? 'Firefox add-on' : 'Extension');
  const ext = firefox ? checks.firefox() : checks.chrome();
  for (const l of ext.lines) write(`  ${l}`);
  write(`\nPairing (waiting up to 15 s for the ${firefox ? 'add-on' : 'extension'})`);
  const pair = await (firefox ? checks.firefoxPair() : checks.chromePair());
  for (const l of pair.lines) write(`  ${l}`);
  if (!firefox && checks.firefoxFound()) write('\n· the bopbop Firefox add-on is installed too: check it with npx bopbop doctor --browser firefox');
  const ok = ext.ok && pair.ok;
  write(ok ? '\nAll good.' : `\nFix the ✖ lines above, then run npx bopbop doctor${firefox ? ' --browser firefox' : ''} again.`);
  return ok ? 0 : 1;
}
