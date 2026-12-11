// WebDriver BiDi transport. The extension remains responsible for tabs and pairing.
import { WebSocket } from 'ws';
import { checkBidiCommand } from './deadline.ts';

export interface BidiContext {
  context: string;
  url: string;
  children?: BidiContext[] | null;
  parent?: string | null;
  originalOpener?: string | null;
}

type BidiEvaluation =
  | { type: 'success'; result: { type: string; value?: unknown; sharedId?: string; handle?: string }; realm: string }
  | { type: 'exception'; exceptionDetails: { text: string }; realm: string };

export type BidiPointerAction = { type: 'pointerMove'; x: number; y: number; duration?: number } | { type: 'pointerDown' | 'pointerUp'; button: number };
type BidiKeyAction = { type: 'keyDown' | 'keyUp'; value: string };
export type BidiInputSource =
  | { type: 'pointer'; id: string; parameters: { pointerType: 'mouse' }; actions: BidiPointerAction[] }
  | { type: 'key'; id: string; actions: BidiKeyAction[] }
  | { type: 'wheel'; id: string; actions: { type: 'scroll'; x: number; y: number; deltaX: number; deltaY: number; duration: number }[] };

export interface BidiBytes {
  type: 'string' | 'base64';
  value: string;
}
export type BidiHeaders = { name: string; value: BidiBytes }[];
export interface BidiNetworkEvent {
  context: string | null;
  timestamp: number;
  redirectCount: number;
  request: {
    request: string;
    url: string;
    method: string;
    headers: BidiHeaders;
    destination?: string;
    initiatorType?: string | null;
    timings?: Record<string, number>;
  };
}

/** Commands used by the Firefox backend. */
export interface BidiCommands {
  'network.addDataCollector': {
    params: { dataTypes: ['response']; maxEncodedDataSize: number; contexts: string[] };
    result: { collector: string };
  };
  'network.getData': {
    params: { dataType: 'response'; request: string; collector: string };
    result: { bytes: BidiBytes };
  };
  'network.disownData': { params: { dataType: 'response'; collector: string; request: string }; result: Record<string, never> };
  'network.removeDataCollector': { params: { collector: string }; result: Record<string, never> };
  'session.new': { params: { capabilities: Record<string, unknown> }; result: { sessionId: string; capabilities: Record<string, unknown> } };
  'session.end': { params: Record<string, never>; result: Record<string, never> };
  'session.subscribe': { params: { events: string[]; contexts?: string[] }; result: { subscription: string } };
  'webExtension.install': { params: { extensionData: { type: 'path' | 'archivePath'; path: string } }; result: { extension: string } };
  'browsingContext.getTree': { params: { maxDepth?: number; 'moz:scope'?: 'chrome' }; result: { contexts: BidiContext[] } };
  'browsingContext.create': { params: { type: 'tab' | 'window'; background?: boolean }; result: { context: string } };
  'browsingContext.navigate': {
    params: { context: string; url: string; wait?: 'none' | 'interactive' | 'complete' };
    result: { navigation: string | null; url: string };
  };
  'browsingContext.close': { params: { context: string }; result: Record<string, never> };
  'input.performActions': { params: { context: string; actions: BidiInputSource[] }; result: Record<string, never> };
  'input.releaseActions': { params: { context: string }; result: Record<string, never> };
  'input.setFiles': { params: { context: string; element: { sharedId: string }; files: string[] }; result: Record<string, never> };
  'script.disown': { params: { target: { context: string; sandbox: string }; handles: string[] }; result: Record<string, never> };
  'browsingContext.handleUserPrompt': { params: { context: string; accept: boolean; userText?: string }; result: Record<string, never> };
  'browsingContext.setViewport': {
    params: { context: string; viewport: { width: number; height: number } | null; devicePixelRatio: number | null };
    result: Record<string, never>;
  };
  'emulation.setUserAgentOverride': { params: { userAgent: string | null; contexts: string[] }; result: Record<string, never> };
  'emulation.setLocaleOverride': { params: { locale: string | null; contexts: string[] }; result: Record<string, never> };
  'emulation.setTimezoneOverride': { params: { timezone: string | null; contexts: string[] }; result: Record<string, never> };
  'emulation.setGeolocationOverride': {
    params: { coordinates: { latitude: number; longitude: number; accuracy: number } | null; contexts: string[] };
    result: Record<string, never>;
  };
  'emulation.setNetworkConditions': { params: { networkConditions: { type: 'offline' } | null; contexts: string[] }; result: Record<string, never> };
  'permissions.setPermission': {
    params: { descriptor: { name: 'geolocation' }; state: 'granted' | 'prompt'; origin: string };
    result: Record<string, never>;
  };
  'script.evaluate': {
    params: { target: { context: string; sandbox?: string }; expression: string; awaitPromise: boolean; resultOwnership?: 'none' | 'root' };
    result: BidiEvaluation;
  };
}

export interface BidiEvents {
  'network.beforeRequestSent': BidiNetworkEvent;
  'network.responseCompleted': BidiNetworkEvent & {
    response: { status: number; statusText: string; mimeType: string; protocol: string; headers: BidiHeaders; bytesReceived: number };
  };
  'network.fetchError': BidiNetworkEvent & { errorText: string };
  'log.entryAdded': {
    type: string;
    level: string;
    text: string | null;
    source: { context?: string; realm: string };
    timestamp: number;
    method?: string;
    stackTrace?: { callFrames: { url: string; lineNumber: number; columnNumber: number; functionName: string }[] };
  };
  'browsingContext.contextCreated': BidiContext;
  'browsingContext.userPromptOpened': { context: string; type: string; message: string; defaultValue?: string };
  'browsingContext.contextDestroyed': BidiContext;
  'browsingContext.navigationStarted': { context: string; navigation: string | null; url: string; timestamp: number };
  'browsingContext.domContentLoaded': { context: string; navigation: string | null; url: string; timestamp: number };
}

export class FirefoxBidi {
  #ws: WebSocket;
  #id = 0;
  #closed = false;
  #pending = new Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void; timer: ReturnType<typeof setTimeout> }>();
  #listeners = new Map<string, Set<(params: never) => void>>();
  #closeListeners = new Set<() => void>();

  private constructor(ws: WebSocket) {
    this.#ws = ws;
    ws.on('message', (data) => {
      let msg;
      try {
        msg = JSON.parse((Array.isArray(data) ? Buffer.concat(data) : Buffer.isBuffer(data) ? data : Buffer.from(data)).toString());
      } catch {
        return;
      }
      if (!msg || typeof msg !== 'object') return;
      if (msg.type === 'event') {
        for (const fn of this.#listeners.get(msg.method) || []) fn(msg.params as never);
        return;
      }
      if (msg.type !== 'success' && msg.type !== 'error') return;
      const pending = this.#pending.get(msg.id);
      if (!pending) return;
      this.#pending.delete(msg.id);
      clearTimeout(pending.timer);
      if (msg.type === 'error') pending.reject(new Error(`${msg.error}: ${msg.message}`));
      else pending.resolve(msg.result);
    });
    ws.on('close', () => this.#finish(new Error('Firefox BiDi connection closed')));
    ws.on('error', (error) => this.#finish(error));
  }

  static async connect(port: number, { timeoutMs = 30000 } = {}): Promise<FirefoxBidi> {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/session`);
    const bidi = new FirefoxBidi(ws);
    try {
      await new Promise<void>((resolve, reject) => {
        const cleanup = () => {
          clearTimeout(timer);
          ws.off('open', opened);
          ws.off('error', failed);
          ws.off('close', closed);
        };
        const opened = () => {
          cleanup();
          resolve();
        };
        const failed = (error: Error) => {
          cleanup();
          reject(error);
        };
        const closed = () => failed(new Error('Firefox BiDi connection closed before opening'));
        const timer = setTimeout(() => failed(new Error('Firefox BiDi connection timed out')), timeoutMs);
        ws.once('open', opened);
        ws.once('error', failed);
        ws.once('close', closed);
      });
      await bidi.send('session.new', { capabilities: { alwaysMatch: { unhandledPromptBehavior: { default: 'ignore' } } } }, timeoutMs);
      return bidi;
    } catch (error) {
      bidi.close();
      throw error;
    }
  }

  get closed() {
    return this.#closed;
  }

  send<M extends keyof BidiCommands>(method: M, params: BidiCommands[M]['params'], timeoutMs = 30000): Promise<BidiCommands[M]['result']> {
    if (this.#closed || this.#ws.readyState !== WebSocket.OPEN) return Promise.reject(new Error('Firefox BiDi connection closed'));
    try {
      checkBidiCommand(method);
    } catch (e) {
      return Promise.reject(e);
    }
    const id = ++this.#id;
    return new Promise((resolve, reject) => {
      const fail = (error: Error) => {
        const p = this.#pending.get(id);
        if (!p) return;
        clearTimeout(p.timer);
        this.#pending.delete(id);
        reject(error);
      };
      const timer = setTimeout(() => fail(new Error(`Firefox BiDi did not answer ${method} in ${timeoutMs} ms`)), timeoutMs);
      this.#pending.set(id, { resolve: (value) => resolve(value as BidiCommands[M]['result']), reject, timer });
      try {
        this.#ws.send(JSON.stringify({ id, method, params }), (error) => {
          if (error) fail(error);
        });
      } catch (error) {
        fail(error as Error);
      }
    });
  }

  subscribe(events: (keyof BidiEvents)[]) {
    return this.send('session.subscribe', { events });
  }

  on<M extends keyof BidiEvents>(method: M, listener: (params: BidiEvents[M]) => void): () => void {
    let listeners = this.#listeners.get(method);
    if (!listeners) this.#listeners.set(method, (listeners = new Set()));
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  }

  onClose(listener: () => void): () => void {
    if (this.#closed) listener();
    else this.#closeListeners.add(listener);
    return () => {
      this.#closeListeners.delete(listener);
    };
  }

  #finish(error: Error) {
    if (this.#closed) return;
    this.#closed = true;
    for (const p of this.#pending.values()) {
      clearTimeout(p.timer);
      p.reject(error);
    }
    this.#pending.clear();
    this.#listeners.clear();
    for (const fn of this.#closeListeners) fn();
    this.#closeListeners.clear();
  }

  /** End the WebDriver session, then close. Firefox keeps a session after its socket closes (one session per
   * Firefox), so a user's Firefox stays busy for other tools until session.end or a restart. */
  async end(timeoutMs = 2000) {
    await this.send('session.end', {}, timeoutMs).catch(() => {});
    this.close();
  }

  close() {
    this.#finish(new Error('Firefox BiDi connection closed'));
    this.#ws.terminate();
  }
}
