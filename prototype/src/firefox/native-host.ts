// Zero-paste pairing for Firefox: the same host as Chrome (src/native-host.ts, answers {type:'pair'} with the relay
// token), registered for Firefox. Firefox reads per-user host manifests from a fixed folder and allows only the add-on
// IDs in allowed_extensions. macOS and Linux only for now (Windows needs a registry key: paste the token there).
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { HOST_NAME, installNativeHost } from '../native-host.ts';
import { TOKEN_FILE, relayToken } from '../relay.ts';

export const FIREFOX_EXTENSION_ID = 'bopbop@bopbop.dev';

/** Firefox's per-user NativeMessagingHosts folder, or null (Windows, unknown platform). */
export function firefoxHostDir(home = homedir(), platform = process.platform): string | null {
  if (platform === 'darwin') return join(home, 'Library', 'Application Support', 'Mozilla', 'NativeMessagingHosts');
  if (platform === 'linux') return join(home, '.mozilla', 'native-messaging-hosts');
  return null;
}

export function firefoxHostManifest(launcher: string, ids = [FIREFOX_EXTENSION_ID]) {
  return (
    JSON.stringify(
      { name: HOST_NAME, description: 'bopbop: pairs the Firefox extension with the local MCP server', path: launcher, type: 'stdio', allowed_extensions: ids },
      null,
      2,
    ) + '\n'
  );
}

/** Install or update the host for Firefox. Returns the manifest path it wrote, or null (unchanged / unsupported). */
export function setupFirefoxNativePairing(log: (m: string) => void, { home = homedir(), platform = process.platform } = {}) {
  if (process.env.BBM_NATIVE_HOST === '0') return null;
  if (process.env.BBM_RELAY_TOKEN) {
    log('[bopbop] BBM_RELAY_TOKEN is set: paste it on the Firefox extension options page (no native pairing)');
    return null;
  }
  const dir = firefoxHostDir(home, platform);
  if (!dir) return null;
  relayToken();
  const { launcher } = installNativeHost({ dirs: [], regKeys: [], ids: [], tokenFile: TOKEN_FILE, binDir: dirname(TOKEN_FILE), platform });
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `${HOST_NAME}.json`);
  const content = firefoxHostManifest(launcher);
  if (existsSync(file) && readFileSync(file, 'utf8') === content) return null;
  writeFileSync(file, content);
  log(`[bopbop] Firefox native pairing host installed: ${file}`);
  return file;
}
