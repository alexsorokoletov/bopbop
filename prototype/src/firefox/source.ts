// One FirefoxController per live extension link (BBM_BROWSER=firefox). When the link drops (extension reload,
// Firefox restart), the next get() waits for the extension to pair again and builds a new controller.
import { listenFirefoxRelayAuto, FirefoxRelay, type FirefoxLink } from './relay.ts';
import { FirefoxController, type FirefoxControllerOptions } from './controller.ts';
import { RECONNECT_NOTICE } from '../session.ts';
import { launchFirefox } from './launch.ts';
import { attachFirefoxBidi, EXTENSION_ONLY } from './attach.ts';

/** Build and start a controller. An add-on older than BiDi support (0.1.3 and earlier, e.g. a user's AMO add-on in
 * attach mode) has no BiDi commands: end the BiDi session and run extension-only, with the reason as a notice. */
export async function startController(link: FirefoxLink, opts: FirefoxControllerOptions): Promise<{ controller: FirefoxController; notice?: string }> {
  const controller = new FirefoxController(link, opts);
  try {
    await controller.init();
    return { controller };
  } catch (error) {
    if (!opts.bidi || !/^unknown command\b/.test(String((error as Error).message))) throw error;
    controller.bidiMap?.close();
    await opts.bidi.end();
    const fallback = new FirefoxController(link, { ...opts, bidi: undefined });
    await fallback.init();
    return { controller: fallback, notice: `the bopbop add-on (${link.build}) has no BiDi support: update it to 0.1.4 or later; ${EXTENSION_ONLY}` };
  }
}

export class FirefoxSource {
  #relay: Promise<FirefoxRelay> | undefined;
  #opts: FirefoxControllerOptions & { port?: number; token?: string };
  #controller: FirefoxController | undefined;
  #pending: Promise<FirefoxController> | undefined;
  #lost = false;
  #launch: ReturnType<typeof launchFirefox> | undefined;
  #abort = new AbortController();
  #attachPort: number | undefined;
  #log: (message: string) => void = () => {};
  #notice = '';
  /** Called with each new controller's backend (true: BiDi): the server shows or hides the BiDi tools. */
  onBackend: (bidi: boolean) => void = () => {};
  /** The live link (shutdown closes it). */
  browser: Promise<{ close(): void }> | undefined;

  constructor(opts: FirefoxControllerOptions & { port?: number; token?: string } = {}) {
    this.#opts = opts;
  }

  relay() {
    const { port, token } = this.#opts;
    this.#relay ||= port ? FirefoxRelay.listen({ port, token }) : listenFirefoxRelayAuto({ token });
    return this.#relay;
  }

  /** Launched mode owns its process and BiDi session for the lifetime of this source. */
  async launch() {
    const relay = await this.relay();
    this.#launch ||= launchFirefox(relay.token, () => relay.link({ timeoutMs: 15000 }), { signal: this.#abort.signal });
    this.#opts.bidi = (await this.#launch).bidi;
  }

  /** Attach mode: BiDi to the user's Firefox. False (with the reason in the next tool result) means extension-only. */
  async attach(port: number, log: (message: string) => void = () => {}) {
    this.#attachPort = port;
    this.#log = log;
    this.#opts.dialogShim = true;
    return this.#connectAttached();
  }

  async #connectAttached() {
    const log = this.#log;
    const { bidi, message } = await attachFirefoxBidi(this.#attachPort!);
    this.#opts.bidi = bidi;
    if (message) {
      this.#notice = message;
      log(`[bopbop] ${message}`);
    } else log(`[bopbop] Firefox BiDi attached on port ${this.#attachPort}: trusted input, eval, console, network, emulate`);
    return !!bidi;
  }

  get(): Promise<FirefoxController> {
    // An attached BiDi session can end while the extension stays (port closed): drop the link too, so the
    // extension pairs again and the next controller reconnects BiDi (or runs extension-only, with a notice).
    if (this.#controller?.bidi?.closed) this.#controller.link.close();
    if (this.#controller && !this.#controller.link.closed) return Promise.resolve(this.#controller);
    if (this.#controller) {
      this.#controller = undefined;
      this.#lost = true;
    }
    this.#pending ||= this.#build().finally(() => {
      this.#pending = undefined;
    });
    return this.#pending;
  }

  async #build() {
    const relay = await this.relay();
    const pending: Promise<FirefoxLink> = relay.link({ timeoutMs: relay.pairings() ? 30000 : 120000 });
    this.browser = pending;
    const link = await pending;
    // After pairing (Firefox may still be restarting before it), retry a missing or closed attached session. Also after an
    // add-on without BiDi commands: an updated add-on reloads and pairs again.
    if (this.#attachPort && (!this.#opts.bidi || this.#opts.bidi.closed)) await this.#connectAttached();
    const { controller: c, notice } = await startController(link, this.#opts);
    if (notice) {
      this.#opts.bidi = undefined; // ended
      this.#log(`[bopbop] ${notice}`);
    }
    c.notice = [this.#lost ? RECONNECT_NOTICE : '', this.#notice, notice].filter(Boolean).join('\n');
    this.#lost = false;
    this.#notice = '';
    this.#controller = c;
    this.onBackend(!!c.bidi);
    return c;
  }

  async close() {
    this.#abort.abort();
    this.#controller?.link.close();
    this.#controller?.bidiMap?.close();
    // attach mode: end only our session (a closed socket would leave it open); the user's Firefox keeps running
    if (this.#attachPort) await this.#opts.bidi?.end();
    if (this.#launch) await this.#launch.then((browser) => browser.close()).catch(() => {});
    if (this.#relay) await (await this.#relay).close();
  }
}
