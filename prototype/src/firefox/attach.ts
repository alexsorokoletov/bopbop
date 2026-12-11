// Attach mode (BBM_FIREFOX_BIDI=<port>): BiDi to the user's own Firefox, started with --remote-debugging-port.
// bopbop never starts, stops or changes that Firefox. When BiDi is not available, Firefox mode stays extension-only.
import { FirefoxBidi } from './bidi.ts';

export function parseBidiPort(value: string): number {
  const port = Number(value.trim());
  if (!/^\d+$/.test(value.trim()) || port < 1 || port > 65535)
    throw new Error(`BBM_FIREFOX_BIDI must be the port number of Firefox's --remote-debugging-port (for example 9222), not ${JSON.stringify(value)}`);
  return port;
}

export const EXTENSION_ONLY = 'staying in extension mode (synthetic input; no eval, console, network or emulate)';

/** Connect; on failure return the reason as one line instead of throwing. */
export async function attachFirefoxBidi(port: number, { timeoutMs = 10000 } = {}): Promise<{ bidi?: FirefoxBidi; message?: string }> {
  try {
    return { bidi: await FirefoxBidi.connect(port, { timeoutMs }) };
  } catch (error) {
    const reason = String((error as Error).message);
    // Firefox allows one WebDriver session: geckodriver, Playwright, Puppeteer or another bopbop may hold it.
    if (/session not created/i.test(reason))
      return {
        message: `Firefox BiDi port ${port} already has a WebDriver session (another tool is connected, or an earlier bopbop was killed: restart Firefox to free it); ${EXTENSION_ONLY}`,
      };
    if (/ECONNREFUSED|closed before opening|timed out/i.test(reason))
      return { message: `no Firefox BiDi on 127.0.0.1:${port} (start Firefox with --remote-debugging-port ${port}); ${EXTENSION_ONLY}` };
    return { message: `Firefox BiDi on port ${port} failed: ${reason.split('\n')[0]}; ${EXTENSION_ONLY}` };
  }
}
