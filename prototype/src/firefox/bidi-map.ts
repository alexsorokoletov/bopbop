import { randomUUID } from 'node:crypto';
import type { FirefoxBidi } from './bidi.ts';
import type { FirefoxLink } from './relay.ts';

export const BIDI_MARK_ATTRIBUTE = 'data-bopbop-bidi';
// Invalidate on close, early on navigation, and again when the new document is ready (including reloads).
const INVALIDATING_EVENTS = ['browsingContext.contextDestroyed', 'browsingContext.navigationStarted', 'browsingContext.domContentLoaded'] as const;

const originOf = (url: string) => URL.parse(url)?.origin ?? url;

/** Matches identity, never URL: multiple tabs can show the same page. */
export class FirefoxBidiMap {
  #bidi: FirefoxBidi;
  #link: Pick<FirefoxLink, 'send'>;
  #cache = new Map<string, string>();
  #pending = new Map<string, Promise<string>>();
  // Ownership survives a navigation so a native dialog during load can be answered without page evaluation.
  #owners = new Map<string, number>();
  #off: (() => void)[];
  #ready: Promise<unknown> | undefined;
  #generations = new Map<string, number>();
  #closed = false;

  constructor(bidi: FirefoxBidi, link: Pick<FirefoxLink, 'send'>) {
    this.#bidi = bidi;
    this.#link = link;
    const invalidate = ({ context }: { context: string }) => {
      this.#generations.set(context, (this.#generations.get(context) ?? 0) + 1);
      for (const [tabId, cached] of this.#cache) if (cached === context) this.#cache.delete(tabId);
    };
    this.#off = [
      ...INVALIDATING_EVENTS.map((e) => bidi.on(e, invalidate)),
      bidi.on('browsingContext.contextDestroyed', ({ context }) => this.#owners.delete(context)),
      bidi.onClose(() => this.close()),
    ];
  }

  async init() {
    this.#ready ||= this.#bidi.subscribe([...INVALIDATING_EVENTS]);
    await this.#ready;
  }

  tabForContext(context: string) {
    return this.#owners.get(context);
  }

  get(tabId: number, frameId = 0): Promise<string> {
    if (this.#closed) return Promise.reject(new Error('Firefox BiDi tab map closed'));
    const key = `${tabId}:${frameId}`;
    const cached = this.#cache.get(key);
    if (cached) return Promise.resolve(cached);
    let pending = this.#pending.get(key);
    if (!pending) {
      pending = this.#find(tabId, frameId).finally(() => this.#pending.delete(key));
      this.#pending.set(key, pending);
    }
    return pending;
  }

  async #find(tabId: number, frameId: number): Promise<string> {
    await this.init();
    const nonce = randomUUID();
    // Capture before marking: the target context is not known until the nonce matches.
    const generations = new Map(this.#generations);
    let matched: string | undefined;
    try {
      // The page in the marked tab can read the nonce, copy it into another document it controls and remove its own.
      // So a match must also be the very document the add-on marked: its performance.timeOrigin (add-ons after 0.1.4)
      // is read through the add-on's and BiDi's script wrappers, which page code cannot change, and it belongs to that
      // document only. It must also have the origin the add-on saw (not the full URL, which history.pushState can
      // change between the two reads), belong to no other tab, and be the only one.
      const marked = (await this.#link.send('mark', { tabId, frameId, nonce })) as { url?: unknown; timeOrigin?: unknown } | null;
      const origin = typeof marked?.url === 'string' ? originOf(marked.url) : undefined;
      const timeOrigin = typeof marked?.timeOrigin === 'number' ? marked.timeOrigin : undefined;
      const { contexts } = await this.#bidi.send('browsingContext.getTree', frameId === 0 ? { maxDepth: 0 } : {});
      const candidates = [...contexts];
      for (const { context, url: contextUrl, children } of candidates) {
        if (frameId !== 0 && children) candidates.push(...children);
        if (origin !== undefined && originOf(contextUrl) !== origin) continue;
        const owner = this.#owners.get(context);
        if (owner !== undefined && owner !== tabId) continue;
        // Unrelated contexts may close, navigate or be inaccessible while we search.
        const result = await this.#bidi
          .send('script.evaluate', {
            target: { context, sandbox: 'bopbop-map' },
            expression: `[document.documentElement?.getAttribute(${JSON.stringify(BIDI_MARK_ATTRIBUTE)}) === ${JSON.stringify(nonce)}, performance.timeOrigin]`,
            awaitPromise: false,
          })
          .catch(() => null);
        if (result?.type !== 'success' || result.result.type !== 'array') continue;
        const [hasNonce, start] = result.result.value as { value?: unknown }[];
        if (hasNonce?.value !== true) continue;
        if (timeOrigin !== undefined && start?.value !== timeOrigin) continue;
        if (matched) throw new Error(`Found more than one Firefox context for extension tab ${tabId}; refusing to guess`);
        matched = context;
      }
      if (!matched) throw new Error(`No Firefox BiDi context found for extension tab ${tabId}`);
    } finally {
      // Also clean up after failed searches. A navigated/closed tab may no longer have the marker.
      await this.#link.send('unmark', { tabId, frameId, nonce }).catch(() => {});
    }
    // Cleanup also yields to context events. Do not expose or cache a match until it finishes.
    if (this.#closed) throw new Error('Firefox BiDi tab map closed while mapping tab');
    if (generations.get(matched) !== this.#generations.get(matched)) throw new Error(`Firefox context changed while mapping tab ${tabId}; retry`);
    this.#cache.set(`${tabId}:${frameId}`, matched);
    this.#owners.set(matched, tabId);
    return matched;
  }

  close() {
    this.#closed = true;
    this.#generations.clear();
    this.#cache.clear();
    this.#owners.clear();
    for (const off of this.#off) off();
    this.#off = [];
  }
}
