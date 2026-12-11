// Firefox relay: the local WebSocket server the bopbop Firefox extension connects to (BBM_BROWSER=firefox).
// Pairing is the same as the Chrome relay (src/relay.ts): mutual HMAC challenge-response over the shared token, so the
// token never crosses the wire and the extension runs nothing before the server has proved itself. After pairing the
// link speaks a small JSON RPC ({id, method, params} -> {id, result|error}; events {event, ...}), not CDP: Firefox
// has no debugger API for extensions.
// Ports: 9433..9462 (the Chrome relay uses 9333..9362), so a Chrome and a Firefox server never take each other's link.
import { WebSocketServer, type WebSocket } from 'ws';
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { relayToken } from '../relay.ts';
import { checkRelayCommand } from './deadline.ts';

export const FIREFOX_PORT = 9433;
export const FIREFOX_SLOTS = 30;
// Firefox gives each installed add-on a random UUID origin.
const ORIGIN = /^moz-extension:\/\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

const rawText = (d: Buffer | ArrayBuffer | Buffer[]) => (Array.isArray(d) ? Buffer.concat(d) : Buffer.isBuffer(d) ? d : Buffer.from(d)).toString();
export const proof = (token: string, role: string, nonce: string) => createHmac('sha256', token).update(`${role}:${nonce}`).digest('hex');
const same = (a: unknown, b: string): boolean => typeof a === 'string' && a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));

type Json = any;
type Listener = (msg: Json) => void;

/** One paired extension link. */
export class FirefoxLink {
  build: string;
  closed = false;
  #ws: WebSocket;
  #id = 0;
  #pending = new Map<number, { res: (v: Json) => void; rej: (e: Error) => void; timer: ReturnType<typeof setTimeout> }>();
  #listeners = new Set<Listener>();
  #onClose: (() => void)[] = [];

  constructor(ws: WebSocket, build: string) {
    this.#ws = ws;
    this.build = build;
    ws.on('message', (d) => {
      let msg: Json;
      try {
        msg = JSON.parse(rawText(d));
      } catch {
        return;
      }
      if (msg.event) {
        for (const l of this.#listeners) l(msg);
        return;
      }
      const p = this.#pending.get(msg.id);
      if (!p) return;
      this.#pending.delete(msg.id);
      clearTimeout(p.timer);
      if (msg.error) p.rej(new Error(msg.error));
      else p.res(msg.result);
    });
    ws.on('close', () => {
      this.closed = true;
      for (const p of this.#pending.values()) {
        clearTimeout(p.timer);
        p.rej(new Error('Firefox connection closed'));
      }
      this.#pending.clear();
      for (const cb of this.#onClose) cb();
    });
  }

  send(method: string, params: Json = {}, timeoutMs = 30000): Promise<Json> {
    if (this.closed) return Promise.reject(new Error('Firefox connection closed'));
    try {
      checkRelayCommand(method, params);
    } catch (e) {
      return Promise.reject(e);
    }
    const id = ++this.#id;
    return new Promise((res, rej) => {
      const timer = setTimeout(() => {
        this.#pending.delete(id);
        rej(new Error(`Firefox did not answer ${method} in ${timeoutMs / 1000} s`));
      }, timeoutMs);
      timer.unref?.();
      this.#pending.set(id, { res, rej, timer });
      this.#ws.send(JSON.stringify({ id, method, params }));
    });
  }

  on(fn: Listener) {
    this.#listeners.add(fn);
    return () => this.#listeners.delete(fn);
  }

  onClose(fn: () => void) {
    this.#onClose.push(fn);
  }

  /** Unusable at once (the socket's close event comes later): the source then waits for a fresh pairing. */
  close() {
    this.closed = true;
    this.#ws.close();
  }
}

export interface FirefoxRelayOptions {
  port?: number;
  token?: string;
  log?: (m: string) => void;
}

/** A relay port that stays open for the life of the server; the extension may pair again after a reload. */
export class FirefoxRelay {
  readonly port: number;
  readonly token: string;
  #wss: WebSocketServer;
  #current: FirefoxLink | null = null;
  #waiters = new Set<(l: FirefoxLink) => void>();
  #pairings = 0;
  #log: (m: string) => void;

  private constructor(wss: WebSocketServer, port: number, token: string, log: (m: string) => void) {
    this.#wss = wss;
    this.port = port;
    this.token = token;
    this.#log = log;
  }

  static async listen({ port = FIREFOX_PORT, token, log = (m) => void process.stderr.write(m + '\n') }: FirefoxRelayOptions = {}) {
    const secret = token || relayToken();
    if (secret.length < 16) throw new Error('relay token must be at least 16 chars');
    const wss = new WebSocketServer({ host: '127.0.0.1', port });
    const relay = new FirefoxRelay(wss, port, secret, log);
    wss.on('connection', (ws, req) => relay.#onConnection(ws, req.headers.origin || '', secret));
    await new Promise((res, rej) => {
      wss.once('listening', res);
      wss.once('error', rej);
    });
    wss.on('error', (e) => log(`[bopbop] firefox relay error: ${e.message}`));
    const addr = wss.address();
    const real = typeof addr === 'object' && addr ? addr.port : port;
    (relay as { port: number }).port = real;
    log(`[bopbop] waiting for the Firefox extension on ws://127.0.0.1:${real}`);
    return relay;
  }

  pairings() {
    return this.#pairings;
  }

  /** The live link, or the next one to pair (rejects after timeoutMs). */
  link({ timeoutMs = 120000 } = {}): Promise<FirefoxLink> {
    if (this.#current && !this.#current.closed) return Promise.resolve(this.#current);
    return new Promise((resolve, reject) => {
      const done = (l: FirefoxLink) => {
        clearTimeout(timer);
        resolve(l);
      };
      const timer = setTimeout(() => {
        this.#waiters.delete(done);
        reject(new Error(`the bopbop Firefox extension is not connected on port ${this.port} (Firefox open, extension installed, paired?)`));
      }, timeoutMs);
      this.#waiters.add(done);
    });
  }

  close(): Promise<void> {
    this.#current?.close();
    for (const ws of this.#wss.clients) ws.terminate();
    return new Promise((r) => this.#wss.close(() => r()));
  }

  #onConnection(ws: WebSocket, origin: string, token: string) {
    if (!ORIGIN.test(origin)) {
      this.#log(`[bopbop] rejected connection from origin ${JSON.stringify(origin)}`);
      ws.close(1008, 'origin not allowed');
      return;
    }
    const serverNonce = randomBytes(16).toString('hex');
    let stage = 'hello';
    let build = 'unreported';
    const fail = () => {
      this.#log(`[bopbop] firefox pairing failed (stage ${stage})`);
      ws.close(1008, 'pairing failed');
    };
    const authTimer = setTimeout(fail, 5000);
    const onAuth = (d: Buffer | ArrayBuffer | Buffer[]) => {
      let m;
      try {
        m = JSON.parse(rawText(d));
      } catch {
        return fail();
      }
      if (stage === 'hello' && m.type === 'hello' && typeof m.nonce === 'string' && m.nonce.length >= 16) {
        if (typeof m.build === 'string') build = m.build.slice(0, 200);
        stage = 'auth';
        ws.send(JSON.stringify({ type: 'hello', proof: proof(token, 'server', m.nonce), nonce: serverNonce }));
      } else if (stage === 'auth' && m.type === 'auth' && same(m.proof, proof(token, 'ext', serverNonce))) {
        clearTimeout(authTimer);
        ws.off('message', onAuth);
        void this.#accept(ws, build);
      } else fail();
    };
    ws.on('message', onAuth);
  }

  async #accept(ws: WebSocket, build: string) {
    const old = this.#current;
    if (old && !old.closed) {
      const alive = await old.send('info', {}, 2000).then(
        () => true,
        () => false,
      );
      if (alive) {
        ws.close(1013, 'a browser is already connected');
        return;
      }
      old.close();
    }
    const link = new FirefoxLink(ws, build);
    ws.send(JSON.stringify({ type: 'ready' }));
    this.#current = link;
    this.#pairings++;
    this.#log(this.#pairings === 1 ? '[bopbop] Firefox extension paired and connected' : '[bopbop] Firefox extension connected again');
    this.#log(`[bopbop] extension build: ${JSON.stringify(build)}`);
    for (const w of this.#waiters) w(link);
    this.#waiters.clear();
  }
}

/** Listen on the first free port in [basePort, basePort + slots). */
export async function listenFirefoxRelayAuto({
  basePort = FIREFOX_PORT,
  slots = FIREFOX_SLOTS,
  ...opts
}: FirefoxRelayOptions & { basePort?: number; slots?: number } = {}) {
  for (let port = basePort; port < basePort + slots; port++) {
    try {
      return await FirefoxRelay.listen({ ...opts, port });
    } catch (e: any) {
      if (e.code !== 'EADDRINUSE' && !/EADDRINUSE|in use/i.test(e.message)) throw e;
    }
  }
  throw new Error(`all ${slots} bopbop Firefox slots are taken (ports ${basePort}-${basePort + slots - 1})`);
}
