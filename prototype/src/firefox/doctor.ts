// `bopbop doctor --browser firefox`: is the bopbop add-on installed and on in a Firefox profile, and does it pair?
// Reads each profile's extensions.json (read only) and opens a temporary Firefox relay for the add-on to pair with.
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { listenFirefoxRelayAuto, FIREFOX_PORT, FIREFOX_SLOTS } from './relay.ts';
import { FIREFOX_EXTENSION_ID } from './native-host.ts';
import { TOKEN_FILE } from '../relay.ts';

export const AMO_URL = 'https://addons.mozilla.org/firefox/addon/bopbop/';

export interface FoundAddon {
  profile: string;
  version: string;
  on: boolean;
  temporary: boolean; // loaded from about:debugging: gone after a Firefox restart
}

interface Where {
  home?: string;
  platform?: NodeJS.Platform;
  env?: Record<string, string | undefined>;
}

/** Folders that hold Firefox profiles on this platform (only the ones that exist). */
function profileRoots({ home = homedir(), platform = process.platform, env = process.env }: Where): string[] {
  const roots =
    platform === 'darwin'
      ? [join(home, 'Library/Application Support/Firefox/Profiles')]
      : platform === 'win32'
        ? env.APPDATA
          ? [join(env.APPDATA, 'Mozilla/Firefox/Profiles')]
          : []
        : [join(home, '.mozilla/firefox'), join(home, 'snap/firefox/common/.mozilla/firefox')];
  return roots.filter((r) => existsSync(r));
}

/** The bopbop add-on in every Firefox profile. */
export function findFirefoxAddons(where: Where = {}): FoundAddon[] {
  const found: FoundAddon[] = [];
  for (const root of profileRoots(where)) {
    let profiles: string[] = [];
    try {
      profiles = readdirSync(root).sort();
    } catch {}
    for (const profile of profiles) {
      let addons: any[] = [];
      try {
        addons = JSON.parse(readFileSync(join(root, profile, 'extensions.json'), 'utf8')).addons || [];
      } catch {
        continue; // not a profile, or Firefox never started it
      }
      const a = addons.find((x) => x?.id === FIREFOX_EXTENSION_ID);
      if (!a) continue;
      found.push({
        profile,
        version: String(a.version || '?'),
        on: !!a.active && !a.userDisabled && !a.appDisabled,
        temporary: a.location === 'app-temporary',
      });
    }
  }
  return found;
}

/** ✔/⚠/✖ lines for the add-ons found; ok is false when none is on. */
export function firefoxAddonReport(found: FoundAddon[]): { lines: string[]; ok: boolean } {
  if (!found.length) return { ok: false, lines: [`✖ no bopbop add-on found in Firefox: install it from ${AMO_URL}`] };
  const lines = found.map((f) => `${f.on ? '✔' : '·'} ${f.profile}: bopbop ${f.version}, ${f.on ? 'on' : 'off'}`);
  if (found.some((f) => f.on && f.temporary)) lines.push(`⚠ a temporary add-on (about:debugging) goes away when Firefox restarts: install it from ${AMO_URL}`);
  const ok = found.some((f) => f.on);
  if (!ok) lines.push('✖ the bopbop add-on is off in every profile: turn it on at about:addons');
  if (found.filter((f) => f.on).length > 1) lines.push('⚠ the add-on is on in more than one profile: a session pairs with the first Firefox that connects');
  return { ok, lines };
}

/** Opens a temporary Firefox relay on the first free slot and waits for the add-on to pair with it. */
export async function firefoxPairingCheck({
  basePort = FIREFOX_PORT,
  slots = FIREFOX_SLOTS,
  token,
  waitMs = 15000,
}: { basePort?: number; slots?: number; token?: string; waitMs?: number } = {}): Promise<{ lines: string[]; ok: boolean }> {
  const log: string[] = [];
  let relay;
  try {
    relay = await listenFirefoxRelayAuto({ basePort, slots, token, log: (m) => log.push(m) });
  } catch (e: any) {
    return { ok: false, lines: [`✖ ${e.message}`] };
  }
  const lines: string[] = [];
  if (relay.port > basePort) lines.push(`· other bopbop Firefox sessions use ${relay.port - 1 > basePort ? `${basePort}-${relay.port - 1}` : basePort}`);
  try {
    const link = await relay.link({ timeoutMs: waitMs });
    lines.push(`✔ the Firefox add-on paired on port ${relay.port}, build ${JSON.stringify(link.build)}`);
    return { ok: true, lines };
  } catch {
    if (log.some((m) => m.includes('pairing failed')))
      lines.push(
        `✖ the Firefox add-on connected but has a different token: open the add-on's options page and paste the token from ${TOKEN_FILE} (or remove the token there and restart the agent: it then pairs by itself)`,
      );
    else
      lines.push(
        `✖ the Firefox add-on did not connect in ${Math.max(1, Math.round(waitMs / 1000))} s: is Firefox open and the add-on on? A session with ${slots} busy slots can also block it. Then restart the agent`,
      );
    return { ok: false, lines };
  } finally {
    await relay.close();
  }
}
