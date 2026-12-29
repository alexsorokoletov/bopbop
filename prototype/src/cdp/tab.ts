// One controlled tab over CDP: frames (incl. cross-origin OOPIFs), isolated-world agent,
// trusted input, dialogs, console + network buffers, settle-after-action.

import type { NetworkEntry } from '../network.ts';
import { NORM } from '../eval.ts';
import { callExpired, outsideCall } from '../call.ts';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { pressKey } from './keys.ts';
import type { CDPSession, Json, Listener } from './connection.ts';
import type { CDPBrowser } from './browser.ts';
import { actionLabel, type Overlay } from '../overlay.ts';

export type Allow = ((url: string) => boolean) | null;
export interface Deny {
  name(n: string): boolean;
  url(u: string): boolean;
  js(e: string): boolean;
  spec: { name: string; path: string; flags: string };
}
export interface Frame {
  id: string;
  parentId: string | null | undefined;
  session: CDPSession;
  ctx: number | null;
  mainCtx?: number | null;
  prefix: string;
  url: string;
}
export interface ConsoleEntry {
  level: string;
  text: string;
  url?: string;
  line?: number;
  src?: string;
  ts?: number;
}
export interface NetEntry extends NetworkEntry {
  session: CDPSession;
}
export interface SnapshotOpts {
  mode?: string;
  viewport?: boolean;
  ref?: string;
  scope?: string;
  frames?: boolean;
}
export interface Snapshot {
  lines: string[];
  url?: string;
  title?: string;
  injections: number;
  scroll?: { y: number; h: number; vh: number };
  modal: { ref: string; name: string } | null;
}
export interface LastSnapshot {
  lines: string[];
  url?: string;
  mode?: string;
  scope?: string;
  modal?: string;
}
export interface DialogPolicy {
  accept: boolean;
  text?: string;
  once?: boolean;
}
export interface ClickOpts {
  button?: string;
  count?: number;
  modifiers?: number;
  verb?: string; // overlay label: click (default), type, check...
}
export interface ScreenshotOpts {
  ref?: string;
  clip?: { x: number; y: number; width: number; height: number };
  padding?: number;
  fullPage?: boolean;
  marks?: boolean;
  quality?: number;
  scale?: 'fit' | 'full';
  maxWidth?: number;
}
export interface WaitOpts {
  text?: string;
  gone?: string;
  ref?: string;
  url?: string;
  timeout?: number;
}

const AGENT = readFileSync(fileURLToPath(new URL('../page/agent.js', import.meta.url)), 'utf8');
const OVERLAY = readFileSync(fileURLToPath(new URL('../page/overlay.js', import.meta.url)), 'utf8');
const WORLD = '__bbm';
/** [agent present, its last ref, the document's time origin]: run in bopbop's world at a release and a re-attach. */
const WORLD_STATE = '[!!globalThis.__bbm, globalThis.__bbm?.seq?.() ?? 0, performance.timeOrigin]';
// Frames of other extensions (password managers, ad blockers): the debugger may not touch them.
// Chrome reports them as chrome-extension:// or with a masked URL (":").
const foreignFrame = (url: string | undefined) => url === ':' || (url || '').startsWith('chrome-extension:');
const RING = 300;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// Chrome (158+) never answers Page.createIsolatedWorld for a frame whose navigation was blocked
// (ERR_BLOCKED_BY_CLIENT): without a deadline one such frame stalls the whole tab forever.
const WORLD_TIMEOUT_MS = 3000;
// A re-attach whose setup takes longer than this is blocked (by a native dialog): see #resume.
const RESUME_TIMEOUT_MS = 4000;
// Response bodies Chrome drops with the debugger: the last few small ones are kept for network id=.
const KEEP_BODIES = 30;
/** Reading the kept bodies is best effort: past this, the release goes on without the rest. */
const KEEP_BODIES_MS = 1000;
const KEEP_BODY_BYTES = 256 * 1024;
async function isolatedWorld(session: CDPSession, frameId: string): Promise<Json> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`frame ${frameId} did not answer (no script world in ${WORLD_TIMEOUT_MS} ms)`)), WORLD_TIMEOUT_MS);
  });
  try {
    return await Promise.race([session.send('Page.createIsolatedWorld', { frameId, worldName: WORLD }), deadline]);
  } finally {
    clearTimeout(timer);
  }
}

/** The event line an act result shows for a dialog. */
const dialogEvent = (type: string, message: string, accept: boolean, promptText?: string) =>
  `dialog ${type} ${JSON.stringify(message.slice(0, 120))} -> ${accept ? 'accepted' : 'dismissed'}${type === 'prompt' && accept ? ` with ${JSON.stringify(promptText)}` : ''}`;

export class Tab {
  allow: Allow;
  deny: Deny | null;
  agentSrc: string;
  browser: CDPBrowser;
  targetId: string;
  root: CDPSession;
  sessions: Map<string, CDPSession>;
  frames: Map<string, Frame>;
  prefixes: Map<string, string>;
  nextFrame: number;
  mainFrameId: string | null;
  foreign: Set<string>;
  console: ConsoleEntry[];
  network: Map<string, NetEntry>;
  inflight: Set<string>;
  events: string[];
  dialogPolicy: DialogPolicy | null;
  lastSnapshot: LastSnapshot | null;
  closed: boolean;
  loads: number;
  historyChanges: number;
  ctxWaiters: (() => void)[];
  emulation: { metrics?: Json } | null = null;
  overlay: Overlay | null = null; // the "agent working" overlay driver (null: none)
  // Idle detach (extension mode): the debugger lets go of an idle tab, and the next command takes it back.
  suspended = false;
  gaps: { from: number; to: number }[] = []; // times with no debugger: no network events were recorded
  #suspending: Promise<void> | null = null;
  #resuming: Promise<void> | null = null;
  #attaching: Promise<unknown> | null = null;
  #rawSend: CDPSession['send'];
  #savedPrefix = new Map<string, string>(); // frameId -> ref prefix of an OOPIF frame, given back when it attaches again
  #worlds = new Map<string, { seq: number; origin: number }>(); // frameId -> last ref and document, noted at the release
  /** A script world came back empty after a release (Chrome before 156 does not keep it): old refs are reset. */
  onWorldsLost: (() => void) | null = null;
  #lostNoted = false;
  #offs = new Map<string, (() => void)[]>(); // session id -> removes its CDP listeners
  #replayBefore = 0; // Runtime.enable on a new session repeats the stored console messages: those before this time were seen

  constructor(
    browser: CDPBrowser,
    targetId: string,
    session: CDPSession,
    { allow = null, deny = null, shield = true }: { allow?: Allow; deny?: Deny | null; shield?: boolean } = {},
  ) {
    this.allow = allow;
    this.deny = deny;
    this.agentSrc = AGENT + (deny ? `\n;globalThis.__bbm.guard(${JSON.stringify(deny.spec)});` : '') + (shield ? '\n;globalThis.__bbm.shield();' : '');
    this.browser = browser;
    this.targetId = targetId;
    this.root = session;
    // Every command on the tab takes the debugger back first when it was released while idle.
    this.#rawSend = session.send.bind(session);
    session.send = async (method, params) => {
      if (this.suspended || this.#suspending) await this.resume();
      else if (this.#attaching) await this.#attaching;
      return this.#rawSend(method, params);
    };
    this.sessions = new Map([[session.id, session]]); // sessionId -> session
    this.frames = new Map(); // frameId -> {id, parentId, session, ctx, prefix, url}
    this.prefixes = new Map(); // prefix -> frameId
    this.nextFrame = 1;
    this.mainFrameId = null;
    this.foreign = new Set(); // frame ids of other extensions' frames
    this.console = [];
    this.network = new Map(); // requestId -> entry
    this.inflight = new Set();
    this.events = []; // pending events for the next act result
    this.dialogPolicy = null; // {accept, text, once}
    this.lastSnapshot = null; // {lines: string[], url}
    this.closed = false;
    this.loads = 0; // DOMContentLoaded counter of the main frame
    this.historyChanges = 0;
    this.ctxWaiters = [];
  }

  async init() {
    await this.#setupSession(this.root, true);
  }

  /** Releases the debugger (Chrome's "started debugging this browser" infobar goes away); the next command attaches
   *  again (resume). Refs need no saving: Chrome 156+ keeps each frame's named script world, with the agent and its
   *  refs, for the next session of the same extension (Page.createIsolatedWorld gives the same context back).
   *  An older Chrome gives an empty world: each frame's last ref is noted, so the resume can tell (#checkWorld). */
  suspend() {
    this.#suspending ??= this.#suspend().finally(() => (this.#suspending = null));
    return this.#suspending;
  }

  async #suspend() {
    if (this.suspended || this.closed) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    this.#worlds.clear();
    await Promise.race([Promise.all([this.#keepBodies(), this.#noteWorlds()]), new Promise((r) => (timer = setTimeout(r, KEEP_BODIES_MS)))]);
    clearTimeout(timer);
    // OOPIF frames come back with new sessions: their ref prefixes are noted now, before the detach reports their
    // sessions gone (and the frames dropped)
    const prefixes = [...this.frames].filter(([, f]) => f.session !== this.root).map(([id, f]) => [id, f.prefix] as const);
    // detach before any other change: when the relay cannot (an older extension), the tab stays as it was
    await this.browser.detach(this.targetId).catch((e) => {
      this.#worlds.clear(); // nothing to check: the worlds were never let go
      throw e;
    });
    for (const [id, prefix] of prefixes) this.#savedPrefix.set(id, prefix);
    this.#forgetSessions();
    this.inflight.clear(); // their ends will not be reported
    this.suspended = true;
    this.#replayBefore = Date.now();
  }

  /** Each frame's last ref number and document (its time origin is the same in every world of the document). */
  async #noteWorlds() {
    await Promise.all(
      [...this.frames].map(async ([id, f]) => {
        if (!f.ctx) return;
        const send = f.session === this.root ? this.#rawSend : (m: string, p: Json) => f.session.send(m, p);
        const r = await send('Runtime.evaluate', { expression: WORLD_STATE, contextId: f.ctx, returnByValue: true }).catch(() => null);
        const [, seq, origin] = r?.result?.value ?? [];
        if (seq > 0) this.#worlds.set(id, { seq, origin });
      }),
    );
  }

  /** After a re-attach, before the agent goes in: a world without the agent in the same document came back empty.
   *  Returns the last ref of the old world (the new agent starts after it), or 0. */
  async #checkWorld(s: CDPSession, frameId: string, contextId: number): Promise<number> {
    const old = this.#worlds.get(frameId);
    if (!old) return 0;
    this.#worlds.delete(frameId);
    const r = await s.send('Runtime.evaluate', { expression: WORLD_STATE, contextId, returnByValue: true }).catch(() => null);
    const [agent = true, , origin] = r?.result?.value ?? [];
    return !agent && origin === old.origin ? old.seq : 0;
  }

  /** Chrome's Network agent keeps response bodies only while attached: read the recent text ones first. */
  async #keepBodies() {
    const recent = [...this.network.values()]
      .filter((e) => e.end && !e.failed && !e.body && ['XHR', 'Fetch', 'Document'].includes(e.type ?? '') && (e.size ?? 0) <= KEEP_BODY_BYTES)
      .slice(-KEEP_BODIES);
    for (const e of recent) {
      const send = e.session === this.root ? this.#rawSend : (m: string, p: Json) => e.session.send(m, p);
      const r = await send('Network.getResponseBody', { requestId: e.id }).catch(() => null);
      // the limit holds for the decoded body: a gzip response can be far smaller on the wire
      if (r && r.body.length <= KEEP_BODY_BYTES) {
        e.body = { body: r.body, base64Encoded: r.base64Encoded };
        this.#trimBodies();
      }
    }
  }

  /** At most KEEP_BODIES kept bodies across all release cycles: the oldest go first. */
  #trimBodies() {
    const kept = [...this.network.values()].filter((e) => e.body);
    for (const e of kept.slice(0, -KEEP_BODIES)) delete e.body;
  }

  /** CDP listeners this Tab holds (tests: release cycles must not add any). */
  get listenerCount() {
    return [...this.#offs.values()].reduce((n, o) => n + o.length, 0);
  }

  #unlisten(sessionId: string) {
    for (const off of this.#offs.get(sessionId) ?? []) off();
    this.#offs.delete(sessionId);
  }

  /** Stops this Tab handling events: a new Tab takes over the same session (re-attach after Chrome dropped it). */
  dispose() {
    this.closed = true;
    for (const id of this.#offs.keys()) this.#unlisten(id);
  }

  /** Frames of this session that the page removed while released (Chrome reported nothing then). */
  async #pruneFrames() {
    const { frameTree } = await this.#rawSend('Page.getFrameTree');
    const live = new Set<string>();
    const walk = (n: Json) => {
      live.add(n.frame.id);
      for (const c of n.childFrames || []) walk(c);
    };
    walk(frameTree);
    for (const [id, f] of this.frames)
      if (f.session === this.root && !live.has(id)) {
        this.frames.delete(id);
        this.prefixes.delete(f.prefix);
      }
  }

  /** True while the debugger is released or being taken back: callers wait for resume(). */
  get resumePending() {
    return this.suspended || this.#suspending !== null || this.#resuming !== null;
  }

  // OOPIF sessions end with the root one; their frames come back with new sessions (and their old prefixes).
  #forgetSessions() {
    for (const [id, f] of this.frames) {
      f.ctx = null;
      f.mainCtx = null;
      if (f.session === this.root) continue;
      this.#savedPrefix.set(id, f.prefix);
      this.frames.delete(id);
      this.prefixes.delete(f.prefix);
    }
    // the OOPIF sessions are gone: so are their listeners (a resume sets up new sessions with new ones)
    for (const id of this.sessions.keys()) if (id !== this.root.id) this.#unlisten(id);
    this.sessions = new Map([[this.root.id, this.root]]);
  }

  /** Attaches the debugger again after suspend() and turns on what the session had. */
  resume() {
    if (!this.suspended && !this.#suspending) return this.#resuming ?? Promise.resolve();
    this.#resuming ??= this.#resume().finally(() => (this.#resuming = null));
    return this.#resuming;
  }

  async #resume() {
    if (this.#suspending) await this.#suspending.catch(() => {});
    if (!this.suspended) return;
    const from = this.#replayBefore;
    const url = this.mainFrame?.url;
    this.#lostNoted = false;
    this.#attaching = this.browser.attach(this.targetId).then((s) => {
      // the relay names a tab's session after the tab, so the listeners on this.root hear the new session
      if (s.id !== this.root.id) throw new Error(`re-attach gave session ${s.id}, not ${this.root.id}`);
    });
    this.suspended = false;
    try {
      await this.#attaching;
    } catch (e) {
      this.suspended = true;
      // Chrome may have attached although the reply was refused (the call passed its deadline meanwhile): let go,
      // outside the call, or the debugger stays on while the idle release skips this tab
      await outsideCall(() => this.browser.detach(this.targetId)).catch(() => {});
      throw e;
    } finally {
      this.#attaching = null;
    }
    try {
      await this.#afterAttach(from, url);
    } catch (e) {
      // a failed setup leaves the tab released, so the next command attaches and sets it up again
      if (!this.suspended) {
        this.#forgetSessions();
        this.suspended = true;
        // outside the call: a call past its deadline refuses commands, and the debugger would stay on
        await outsideCall(() => this.browser.detach(this.targetId)).catch(() => {});
      }
      throw e;
    }
  }

  async #afterAttach(from: number, url: string | undefined) {
    // A native dialog the page opened while released blocks the renderer: nothing answers until the user closes it
    // (Chrome tells a new session nothing about it). Let go again, leave the dialog to the user, and say so.
    // Only the page's main thread is probed: setting up its frames may take longer (a blocked frame takes 3 s).
    let timer: ReturnType<typeof setTimeout> | undefined;
    const probe = this.#rawSend('Runtime.evaluate', { expression: '0' });
    probe.catch(() => {});
    const stuck = await Promise.race([
      probe.then(
        () => false,
        () => false,
      ),
      new Promise<boolean>((r) => (timer = setTimeout(() => r(true), RESUME_TIMEOUT_MS))),
    ]);
    clearTimeout(timer);
    if (stuck) {
      this.#forgetSessions();
      this.suspended = true;
      await outsideCall(() => this.browser.detach(this.targetId)).catch(() => {});
      throw new Error(
        'the page does not answer: it probably shows a dialog (alert, confirm or prompt) that opened while bopbop was idle. bopbop does not answer it for you; ask the user to close it, then try again',
      );
    }
    await this.#enable(this.root, true);
    await this.#pruneFrames();
    // cross-origin frames attach as their own sessions a moment later: give them that moment, so their refs work.
    // A frame takes its prefix back on attach (a ref then waits for its setup); one that attaches later than this
    // still gets it back when it comes (a new document forgets the saved ones).
    for (let t0 = Date.now(); this.#savedPrefix.size && Date.now() - t0 < 1000;) await sleep(30);
    this.gaps = [...this.gaps.slice(-9), { from, to: Date.now() }];
    if (this.mainFrame && this.mainFrame.url !== url) this.events.push(`navigated ${this.mainFrame.url} (while bopbop was idle)`);
  }

  async #setupSession(s: CDPSession, isRoot: boolean): Promise<void> {
    this.#listen(s, isRoot);
    await this.#enable(s, isRoot);
  }

  #listen(s: CDPSession, isRoot: boolean) {
    // every listener can be removed (dispose): a Tab replaced by a new one for the same session must stop handling events
    const offs = this.#offs.get(s.id) ?? [];
    this.#offs.set(s.id, offs);
    const on = (method: string, fn: Listener) => offs.push(s.on(method, fn));
    on('Runtime.executionContextCreated', ({ context }) => {
      const fid = context.auxData?.frameId;
      if (!fid || this.foreign.has(fid) || foreignFrame(context.origin)) return;
      if (context.auxData.isDefault) {
        this.#frame(fid, s).mainCtx = context.id;
        return;
      }
      if (context.name !== WORLD) return;
      const f = this.#frame(fid, s);
      // back after a re-attach: the setup first checks the world (an older Chrome gives an empty one and the old
      // refs must fail as reset), then hands the world out; a ref call waiting for it must not run before that
      if (this.#worlds.has(fid)) return;
      f.ctx = context.id;
      f.session = s;
      for (const w of this.ctxWaiters.splice(0)) w();
    });
    on('Runtime.executionContextDestroyed', ({ executionContextId }) => {
      for (const f of this.frames.values()) {
        if (f.session !== s) continue;
        if (f.ctx === executionContextId) f.ctx = null;
        if (f.mainCtx === executionContextId) f.mainCtx = null;
      }
    });
    on('Runtime.executionContextsCleared', () => {
      for (const f of this.frames.values())
        if (f.session === s) {
          f.ctx = null;
          f.mainCtx = null;
        }
    });
    on('Page.frameAttached', ({ frameId, parentFrameId }) => {
      const f = this.#frame(frameId, s);
      f.parentId = parentFrameId;
    });
    on('Page.frameNavigated', ({ frame, type }) => {
      if (foreignFrame(frame.url)) {
        this.foreign.add(frame.id);
        return;
      }
      // a new document: the frames of the old one are gone (Chrome does not always report each one detached)
      this.#dropDescendants(frame.id);
      this.#worlds.delete(frame.id); // and its world is a new one: nothing to check
      const f = this.#frame(frame.id, s);
      f.url = frame.url;
      if (!frame.parentId) {
        if (isRoot) {
          this.#savedPrefix.clear(); // the old document's frames do not come back
          this.#setMain(frame.id);
          this.events.push(`navigated ${frame.url}`);
          // Cache restores do not fire DOMContentLoaded.
          if (type === 'BackForwardCacheRestore') this.historyChanges++;
        }
      } else f.parentId = frame.parentId;
    });
    on('Page.frameDetached', ({ frameId, reason }) => {
      if (reason === 'swap') return; // moved to an OOPIF session
      const f = this.frames.get(frameId);
      if (f && f.session === s) {
        this.frames.delete(frameId);
        this.prefixes.delete(f.prefix);
      }
    });
    on('Page.javascriptDialogOpening', (p) => this.#onDialog(s, p));
    if (isRoot) {
      on('Page.domContentEventFired', () => {
        this.loads++;
      });
      on('Page.navigatedWithinDocument', ({ frameId }) => {
        if (frameId === this.mainFrameId) this.historyChanges++;
      });
    }
    on('Runtime.consoleAPICalled', (p) => {
      if (p.timestamp < this.#replayBefore) return; // seen before the debugger was released
      this.#pushConsole({
        level: p.type === 'warning' ? 'warn' : p.type,
        text: p.args
          .map((a: Json) => a.value ?? a.unserializableValue ?? a.description ?? a.type)
          .join(' ')
          .slice(0, 2000),
        url: p.stackTrace?.callFrames?.[0]?.url,
        line: p.stackTrace?.callFrames?.[0]?.lineNumber,
      });
    });
    on('Runtime.exceptionThrown', ({ timestamp, exceptionDetails: d }) => {
      if (timestamp < this.#replayBefore) return;
      this.#pushConsole({
        level: 'error',
        text: (d.exception?.description || d.text || 'exception').slice(0, 2000),
        url: d.url,
        line: d.lineNumber,
      });
    });
    on('Log.entryAdded', ({ entry }) => {
      if (entry.timestamp < this.#replayBefore) return;
      this.#pushConsole({ level: entry.level === 'warning' ? 'warn' : entry.level, text: entry.text, url: entry.url, src: entry.source });
    });
    on('Network.requestWillBeSent', (p) => {
      if (p.type === 'WebSocket' || p.type === 'EventSource') return;
      if (p.request.url.startsWith('chrome-extension:')) return; // other extensions' scripts in the page: not the site's traffic
      // in-memory blob: loads are not traffic; a blob: Worker's script finishes on the worker's session, never here,
      // so settle would wait 2 s for it (bopbop's overlay glow is such a Worker)
      if (p.request.url.startsWith('blob:')) return;
      this.network.set(p.requestId, {
        id: p.requestId,
        method: p.request.method,
        url: p.request.url,
        type: p.type,
        ts: p.timestamp,
        wall: p.wallTime,
        postData: p.request.postData?.slice(0, 2000),
        session: s,
        status: null,
        reqHeaders: p.request.headers,
      });
      this.inflight.add(p.requestId);
      if (this.network.size > RING) this.network.delete(this.network.keys().next().value!);
    });
    on('Network.responseReceived', ({ requestId, response }) => {
      const e = this.network.get(requestId);
      if (e)
        Object.assign(e, {
          status: response.status,
          statusText: response.statusText,
          mime: response.mimeType,
          timing: response.timing,
          resHeaders: { ...response.headers, ...e.resHeaders },
          protocol: response.protocol,
          remote: response.remoteIPAddress,
        });
    });
    // Raw headers as sent and received, including Cookie and Set-Cookie (the plain events leave them out).
    on('Network.requestWillBeSentExtraInfo', ({ requestId, headers }) => {
      const e = this.network.get(requestId);
      if (e) e.reqHeaders = { ...e.reqHeaders, ...headers };
    });
    on('Network.responseReceivedExtraInfo', ({ requestId, headers }) => {
      const e = this.network.get(requestId);
      if (e) e.resHeaders = { ...e.resHeaders, ...headers };
    });
    on('Network.loadingFinished', ({ requestId, encodedDataLength, timestamp }) => {
      this.inflight.delete(requestId);
      const e = this.network.get(requestId);
      if (e) {
        e.size = encodedDataLength;
        e.end = timestamp;
      }
    });
    on('Network.loadingFailed', ({ requestId, errorText, canceled, timestamp }) => {
      this.inflight.delete(requestId);
      const e = this.network.get(requestId);
      if (e) {
        e.failed = canceled ? 'canceled' : errorText;
        e.end = timestamp;
      }
    });
    // Child targets: cross-origin iframes (OOPIF) and workers.
    on('Target.attachedToTarget', async ({ sessionId, targetInfo, waitingForDebugger }) => {
      const child = s.conn.session(sessionId);
      if (foreignFrame(targetInfo.url)) {
        if (waitingForDebugger) child.send('Runtime.runIfWaitingForDebugger').catch(() => {});
        s.send('Target.detachFromTarget', { sessionId }).catch(() => {});
        return;
      }
      if (targetInfo.type === 'iframe') {
        this.sessions.set(sessionId, child);
        // an OOPIF frame back after a re-attach (its target id is its frame id): take its saved prefix now, so its
        // refs resolve at once and wait for the frame's script world (#ctx), however long the setup takes
        if (this.#savedPrefix.has(targetInfo.targetId)) this.#frame(targetInfo.targetId, child);
        try {
          await this.#setupSession(child, false);
        } catch {}
      }
      if (waitingForDebugger) child.send('Runtime.runIfWaitingForDebugger').catch(() => {});
    });
    on('Target.detachedFromTarget', ({ sessionId }) => {
      this.sessions.delete(sessionId);
      if (sessionId !== this.root.id) this.#unlisten(sessionId);
      for (const [id, f] of this.frames)
        if (f.session?.id === sessionId) {
          this.frames.delete(id);
          this.prefixes.delete(f.prefix);
        }
    });

    if (this.allow || this.deny) {
      // Enforce allowlist and deny policy inside the browser: page-initiated navigations, redirects, frames, popups.
      on('Fetch.requestPaused', ({ requestId, request }) => {
        const why = this.allow && !this.allow(request.url) ? 'not in allowlist' : this.deny?.url(request.url) ? 'blocked_by_policy' : null;
        if (!why) {
          s.send('Fetch.continueRequest', { requestId }).catch(() => {});
          return;
        }
        this.events.push(`blocked navigation to ${request.url.slice(0, 100)} (${why})`);
        s.send('Fetch.failRequest', { requestId, errorReason: 'BlockedByClient' }).catch(() => {});
      });
    }
  }

  async #enable(s: CDPSession, isRoot: boolean): Promise<void> {
    if (this.allow || this.deny) {
      await s.send('Fetch.enable', { patterns: [{ urlPattern: '*', resourceType: 'Document', requestStage: 'Request' }] });
    }
    await Promise.all([
      s.send('Page.enable'),
      s.send('Runtime.enable'),
      s.send('Network.enable', { maxPostDataSize: 2000 }),
      isRoot ? s.send('Performance.enable').catch(() => {}) : null, // perf counters (layouts, script time) count from here
      s.send('Log.enable').catch(() => {}),
      // page keeps "focused" behaviour when the window is in the background (real-profile modes)
      isRoot ? s.send('Emulation.setFocusEmulationEnabled', { enabled: true }).catch(() => {}) : null,
      s.send('Page.addScriptToEvaluateOnNewDocument', { source: this.agentSrc, worldName: WORLD }),
      s.send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: true, flatten: true }).catch(() => {}),
    ]);
    // A new child target waits paused until we resume it. Resume before creating script worlds: Chrome 158+
    // answers Page.createIsolatedWorld only after the frame's navigation commits, and a blocked one never does.
    // Documents that load later get the agent from addScriptToEvaluateOnNewDocument above.
    if (!isRoot) s.send('Runtime.runIfWaitingForDebugger').catch(() => {});
    // Install the agent into the frames that already exist.
    const { frameTree } = await s.send('Page.getFrameTree');
    const visit = async (node: Json, parentId: string | null | undefined): Promise<void> => {
      if (foreignFrame(node.frame.url)) {
        this.foreign.add(node.frame.id);
        return;
      }
      const f = this.#frame(node.frame.id, s);
      f.url = node.frame.url;
      if (parentId) f.parentId = parentId;
      if (!parentId && isRoot) this.#setMain(node.frame.id);
      // a frame whose navigation failed or was blocked shows Chrome's error page: nothing to read or click
      const errorPage = node.frame.unreachableUrl || String(node.frame.url).startsWith('chrome-error:');
      if (!errorPage) {
        try {
          const executionContextId = await this.#installAgent(s, node.frame.id);
          f.ctx = f.ctx || executionContextId;
          for (const w of this.ctxWaiters.splice(0)) w();
        } catch {
          this.#worlds.delete(node.frame.id); // later worlds of this frame are handed out as they come
        }
      }
      for (const c of node.childFrames || []) await visit(c, node.frame.id);
    };
    await visit(frameTree, isRoot ? null : undefined);
  }

  /** The frame's script world with the agent in it. After a re-attach, a world that came back empty (an older
   *  Chrome) gets the agent with its old refs marked reset. */
  async #installAgent(s: CDPSession, frameId: string): Promise<number> {
    const { executionContextId } = await isolatedWorld(s, frameId);
    const lost = await this.#checkWorld(s, frameId, executionContextId);
    await s.send('Runtime.evaluate', { expression: this.agentSrc, contextId: executionContextId });
    if (lost) {
      await s.send('Runtime.evaluate', { expression: `globalThis.__bbm.reset(${lost})`, contextId: executionContextId });
      this.#lostWorld();
    }
    return executionContextId;
  }

  #lostWorld() {
    if (this.#lostNoted) return; // once per re-attach, not once per frame
    this.#lostNoted = true;
    this.events.push('refs were reset when bopbop let go of the tab (this Chrome does not keep them); take a new snapshot');
    this.onWorldsLost?.();
  }

  #dropDescendants(id: string) {
    const isUnder = (f: Frame) => {
      let p = f.parentId;
      for (let hops = 0; p && hops < 50; hops++) {
        if (p === id) return true;
        p = this.frames.get(p)?.parentId;
      }
      return false;
    };
    // find all first: deleting a parent while walking would cut its children's chain
    const gone = [...this.frames].filter(([, f]) => isUnder(f));
    for (const [fid, f] of gone) {
      this.frames.delete(fid);
      this.prefixes.delete(f.prefix);
    }
  }

  // The main frame owns the empty ref prefix (e12, not f1e12). Another frame's context can be reported
  // first (e.g. an extension iframe after a re-attach) and take it; give it back here.
  #setMain(fid: string) {
    this.mainFrameId = fid;
    const f = this.frames.get(fid);
    if (!f || f.prefix === '') return;
    const other = this.frames.get(this.prefixes.get('') ?? '');
    if (other) {
      other.prefix = `f${this.nextFrame++}`;
      this.prefixes.set(other.prefix, other.id);
    }
    this.prefixes.delete(f.prefix);
    f.prefix = '';
    this.prefixes.set('', fid);
  }

  #frame(id: string, session: CDPSession): Frame {
    let f = this.frames.get(id);
    if (!f) {
      const saved = this.#savedPrefix.get(id);
      this.#savedPrefix.delete(id);
      let prefix: string;
      if (saved && !this.prefixes.has(saved)) prefix = saved; // an OOPIF frame back after a re-attach keeps its refs' prefix
      else if (this.mainFrameId === null && session === this.root && this.frames.size === 0) prefix = '';
      else prefix = `f${this.nextFrame++}`;
      f = { id, parentId: null, session, ctx: null, prefix, url: '' };
      this.frames.set(id, f);
      this.prefixes.set(prefix, id);
    } else if (session !== this.root && f.session === this.root) {
      f.session = session; // swapped into an OOPIF session
    }
    return f;
  }

  #pushConsole(e: ConsoleEntry) {
    e.ts = Date.now();
    this.console.push(e);
    if (this.console.length > RING) this.console.shift();
  }

  async #onDialog(s: CDPSession, { type, message, defaultPrompt }: { type: string; message: string; defaultPrompt?: string }) {
    const pol: DialogPolicy = this.dialogPolicy || { accept: true };
    if (this.dialogPolicy?.once) this.dialogPolicy = null;
    const accept = type === 'beforeunload' ? true : pol.accept;
    const promptText = type === 'prompt' ? (pol.text ?? defaultPrompt ?? '') : undefined;
    try {
      await s.send('Page.handleJavaScriptDialog', { accept, promptText });
    } catch {}
    this.events.push(dialogEvent(type, message, accept, promptText));
  }

  /** One message to the page's overlay (top frame, agent world). install: add the overlay code to a document
   *  that has none yet. Returns the overlay's answer, or 'missing' (no overlay code in this document). */
  async ov(msg: Json, install = false): Promise<unknown> {
    const f = this.mainFrame;
    // a released tab (idle detach) shows no overlay: a message must not take the debugger back
    if (!f?.ctx || this.closed || this.resumePending) return undefined;
    const ctx = f.ctx;
    const run = () =>
      f.session.send('Runtime.evaluate', {
        expression: `globalThis.__bbmOv ? globalThis.__bbmOv(${JSON.stringify(msg)}) : 'missing'`,
        contextId: ctx,
        awaitPromise: true,
        returnByValue: true,
      });
    let r = await run();
    if (r.result?.value === 'missing' && install) {
      await f.session.send('Runtime.evaluate', { expression: OVERLAY, contextId: ctx });
      r = await run();
    }
    return r.result?.value;
  }

  /** The overlay shows the action at the point and waits for the pointer. The page may have moved the target
   *  meanwhile (a late layout change): measure again, without scrolling, and return the point to use. */
  async #showAt<P extends { x: number; y: number; name?: string; rect?: Json }>(verb: string, p: P, ref?: string): Promise<P> {
    if (!this.overlay?.on) return p;
    await this.overlay.show(this, { state: 'acting', label: actionLabel(verb, p.name), x: p.x, y: p.y, rect: p.rect });
    return ref ? this.point(ref, { noScroll: true }) : p;
  }

  // ---- agent calls ----
  frameForRef(ref: string | undefined): string {
    const m = /^(f\d+)?e\d+$/.exec(ref || '');
    if (!m) throw new Error(`bad ref "${ref}" (expected e12 or f2e7)`);
    const fid = this.prefixes.get(m[1] || '');
    if (!fid) throw new Error(`frame of ref ${ref} is gone; take a new snapshot`);
    return fid;
  }

  get mainFrame() {
    return this.mainFrameId === null ? undefined : this.frames.get(this.mainFrameId);
  }

  /** The main frame id; a tab always has one once init() has run. */
  get mainId(): string {
    if (this.mainFrameId === null) throw new Error('page has no main frame yet');
    return this.mainFrameId;
  }

  async #ctx(fid: string, timeout = 10000): Promise<Frame> {
    const t0 = Date.now();
    for (;;) {
      const f = this.frames.get(fid);
      if (!f) throw new Error('frame is gone');
      if (f.ctx) return f;
      if (Date.now() - t0 > timeout) {
        // last resort: create the world now (with the same check for a world an older Chrome gave back empty)
        f.ctx = await this.#installAgent(f.session, fid);
        return f;
      }
      await new Promise<void>((r) => {
        this.ctxWaiters.push(r);
        setTimeout(r, 200);
      });
    }
  }

  /** retry=false: the call must not run twice (a request that changes data); a context reset fails instead. */
  async call(fid: string, fn: string, args: Json[] = [], { byValue = true, retry = true } = {}): Promise<Json> {
    if (this.suspended || this.#suspending || this.#resuming) await this.resume();
    for (let attempt = 0; attempt < 3; attempt++) {
      const f = await this.#ctx(fid);
      try {
        const res = await f.session.send('Runtime.evaluate', {
          expression: `globalThis.__bbm.${fn}(${args.map((a) => JSON.stringify(a)).join(',')})`,
          contextId: f.ctx,
          returnByValue: byValue,
          awaitPromise: true,
        });
        if (res.exceptionDetails) {
          const msg: string = res.exceptionDetails.exception?.description?.split('\n')[0] || res.exceptionDetails.text;
          // world without agent (a fresh world after a re-attach reports "reading '<fn>'" without naming __bbm)
          if ((/__bbm/.test(msg) || msg.includes(`reading '${fn}'`)) && attempt < 2) {
            await f.session.send('Runtime.evaluate', { expression: this.agentSrc, contextId: f.ctx });
            continue;
          }
          throw new Error(msg.replace(/^Error: /, ''));
        }
        return byValue ? res.result.value : res.result;
      } catch (e: any) {
        const reset = /Cannot find context|Execution context was destroyed|Inspected target navigated/.test(e.message);
        if (reset && !retry)
          throw new Error(`the page changed while ${fn} ran: it may or may not have taken effect; check before you run it again`, { cause: e });
        if (reset && attempt < 2) {
          f.ctx = null;
          await sleep(100);
          continue;
        }
        throw e;
      }
    }
    throw new Error(`call ${fn}: no page context after 3 attempts`); // not reached: the last attempt returns or throws
  }

  // ---- snapshot ----
  async snapshot(opts: SnapshotOpts = {}): Promise<Snapshot> {
    const lines: string[] = [];
    let injections = 0;
    const visit = async (fid: string, depth: number, ref?: string): Promise<Json> => {
      const f = this.frames.get(fid)!;
      let snap;
      try {
        snap = await this.call(fid, 'snapshot', [{ prefix: f.prefix, mode: opts.mode, viewport: opts.viewport, ref }]);
      } catch (e: any) {
        if (depth === 0) throw e; // the page (or the scope) itself: no snapshot, not one with no URL
        if (callExpired()) throw e; // not an unavailable frame: this call is over and must not return a snapshot
        lines.push(' '.repeat(depth) + `(frame unavailable: ${e.message})`);
        return null;
      }
      if (snap.error) throw new Error(snap.error);
      injections += snap.injections;
      const childAt = new Map();
      for (const fr of snap.frames) childAt.set(fr.at, fr);
      for (let i = 0; i < snap.lines.length; i++) {
        const l = snap.lines[i];
        lines.push(' '.repeat(depth + l.d) + l.t);
        const fr = childAt.get(i);
        if (fr && (opts.frames ?? true)) {
          const cfid = await this.#childFrameId(fid, fr.ref).catch(() => null);
          if (cfid) await visit(cfid, depth + fr.depth + 1);
          else lines.push(' '.repeat(depth + fr.depth + 1) + '(frame not loaded)');
        }
      }
      return snap;
    };
    let ref = opts.ref,
      modal: Snapshot['modal'] = null;
    const scope = opts.scope || 'auto';
    if (!ref && scope !== 'auto' && scope !== 'page') ref = scope;
    if (!ref && scope === 'auto') {
      modal = await this.call(this.mainId, 'modal', [this.mainFrame?.prefix || '']).catch(() => null);
      if (modal) ref = modal.ref;
    }
    let fid = this.mainId;
    if (ref) fid = this.frameForRef(ref);
    const top = await visit(fid, 0, ref);
    return { lines, url: top?.url, title: top?.title, injections, scroll: top?.scroll, modal };
  }

  async #childFrameId(fid: string, ref: string) {
    const f = this.frames.get(fid)!;
    const obj = await this.call(fid, 'el', [ref], { byValue: false });
    const { node } = await f.session.send('DOM.describeNode', { objectId: obj.objectId });
    f.session.send('Runtime.releaseObject', { objectId: obj.objectId }).catch(() => {});
    const id = node.frameId || node.contentDocument?.frameId;
    return id && this.frames.has(id) ? id : null;
  }

  // Offset of a frame's viewport inside the top-level viewport.
  async frameOffset(fid: string): Promise<{ x: number; y: number }> {
    const f = this.frames.get(fid)!;
    if (!f.parentId || fid === this.mainFrameId) return { x: 0, y: 0 };
    const parent = this.frames.get(f.parentId);
    if (!parent) return { x: 0, y: 0 };
    const s = parent.session;
    const { backendNodeId } = await s.send('DOM.getFrameOwner', { frameId: fid });
    const { model } = await s.send('DOM.getBoxModel', { backendNodeId });
    // In-process frames: quads are relative to the session's root frame viewport.
    let rootFid: string = f.parentId;
    for (let r = this.frames.get(rootFid); r?.parentId && this.frames.get(r.parentId)?.session === s; r = this.frames.get(rootFid)) rootFid = r.parentId;
    const base = s === this.root ? { x: 0, y: 0 } : await this.frameOffset(rootFid);
    return { x: base.x + model.content[0], y: base.y + model.content[1] };
  }

  async #scrollOwners(fid: string) {
    let f = this.frames.get(fid);
    while (f && f.parentId && f.id !== this.mainFrameId) {
      const parent = this.frames.get(f.parentId);
      if (!parent) break;
      try {
        const { backendNodeId } = await parent.session.send('DOM.getFrameOwner', { frameId: f.id });
        await parent.session.send('DOM.scrollIntoViewIfNeeded', { backendNodeId });
      } catch {}
      f = parent;
    }
  }

  async point(ref: string, opts: { block?: string; noScroll?: boolean; position?: string } = {}) {
    const fid = this.frameForRef(ref);
    await this.#scrollOwners(fid);
    let p = await this.call(fid, 'point', [ref, opts]);
    if (p.error) throw new Error(p.error);
    let off = await this.frameOffset(fid);
    // Inside a frame, the scroll that brought the element into view reaches the outer frames asynchronously
    // (other processes): measure again, without scrolling, until two reads agree.
    for (let i = 0; i < 5 && fid !== this.mainFrameId; i++) {
      await sleep(50);
      const p2 = await this.call(fid, 'point', [ref, { ...opts, noScroll: true }]);
      if (p2.error) throw new Error(p2.error); // gone or hidden meanwhile: never click the old point
      const off2 = await this.frameOffset(fid);
      const same = p2.x === p.x && p2.y === p.y && off2.x === off.x && off2.y === off.y;
      p = p2;
      off = off2;
      if (same) break;
    }
    const rect = p.rect && { ...p.rect, left: p.rect.left + off.x, right: p.rect.right + off.x, top: p.rect.top + off.y, bottom: p.rect.bottom + off.y };
    return { ...p, x: p.x + off.x, y: p.y + off.y, rect, fid };
  }

  // ---- input ----
  get touch() {
    return !!this.browser?.touch;
  }

  /** The visible part of the page, once the on-screen keyboard stands still: it makes that part smaller and pans it. */
  async visible() {
    const read = () =>
      this.root
        .send('Page.getLayoutMetrics')
        .then(({ cssVisualViewport: v }) => ({ x: v.offsetX as number, y: v.offsetY as number, h: v.clientHeight as number }));
    let v = await read();
    for (let i = 0; i < 10; i++) {
      await sleep(50);
      const now = await read();
      if (now.x === v.x && now.y === v.y && now.h === v.h) break;
      v = now;
    }
    return v;
  }

  /** Closes the on-screen keyboard when it covers a point, as a person does. True: closed, and the page may have moved. */
  async uncover(y: number): Promise<boolean> {
    const { y: top, h } = await this.visible();
    if (y >= top && y <= top + h) return false;
    const frames = [...this.frames].filter(([, f]) => f.ctx).map(([id]) => id);
    await Promise.all(frames.map((id) => this.call(id, 'blurActive', [], { retry: false }).catch(() => {})));
    for (let i = 0; i < 4; i++) if ((await this.visible()).h > h) return true;
    return false;
  }

  /** A finger tap. With mouse events on a phone, the press moves the focus, the on-screen keyboard closes and moves the
   *  page, and the release lands elsewhere: no click. A tap is one gesture. */
  async tap(x: number, y: number) {
    const v = await this.visible();
    const at = { x: x - v.x, y: y - v.y };
    if (at.y < 0 || at.y > v.h) throw new Error('this point is not on the visible part of the page: scroll first');
    let sent = true;
    try {
      await this.root.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [at] });
    } catch (e: any) {
      if (/^stopped before .*passed its deadline/.test(e.message)) sent = false; // the guard stopped it: never reached the page
      throw e;
    } finally {
      if (sent) await this.root.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] }); // no finger stays down
    }
  }

  async mouseClick(x: number, y: number, { button = 'left', count = 1, modifiers = 0 }: ClickOpts = {}) {
    if (this.touch && button === 'left' && count === 1 && !modifiers) return this.tap(x, y);
    const s = this.root;
    await s.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, modifiers });
    for (let i = 1; i <= count; i++) {
      let sent = true;
      try {
        await s.send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button, clickCount: i, modifiers });
      } catch (e: any) {
        if (/^stopped before .*passed its deadline/.test(e.message)) sent = false; // the guard stopped it: never reached the page
        throw e;
      } finally {
        // a press that may have reached the page is always released (no button stays down)
        if (sent) await s.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button, clickCount: i, modifiers });
      }
    }
  }

  async click(ref: string, opts: ClickOpts = {}) {
    let p = await this.point(ref);
    if (this.touch && (await this.uncover(p.y))) p = await this.point(ref); // measure again: the page may have moved
    p = await this.#showAt(opts.verb || 'click', p, ref);
    if (p.fid === this.mainFrameId && !this.touch) {
      await this.mouseClick(p.x, p.y, opts);
      this.overlay?.click(this);
      return p;
    }
    // In a child frame, the browser can send the press to an outer frame while the hit-test data of a frame
    // in another process is not ready yet (just after a load): report a desktop miss without repeating the click.
    // A phone drops a tap while it animates a new tab: retry that too.
    for (let attempt = 0; ; attempt++) {
      await this.call(p.fid, 'armHit', [ref]).catch(() => null);
      await this.mouseClick(p.x, p.y, opts);
      this.overlay?.click(this);
      const missed = this.touch ? await this.#tapMissed(p, ref) : (await this.call(p.fid, 'hitResult', [ref]).catch(() => null)) === false;
      if (!this.touch && missed) return { ...p, unconfirmed: true };
      if (!missed || attempt > 0) return p;
      await sleep(100);
      p = await this.point(ref);
    }
  }

  /** Waits until the page got the click: a phone delivers it late. True only when no touch reached the page at all: a
   *  second tap could otherwise repeat what the first one did. No answer means the click replaced the document.
   *  Only the main document can prove that, with no frame under the finger: else another document may have the touch. */
  async #tapMissed({ fid, frame }: { fid: string; frame?: boolean }, ref: string): Promise<boolean> {
    const got: { touched: boolean; clicked: boolean } | null = await this.call(fid, 'hitWait', [ref, 1000], { retry: false }).catch(() => null);
    return !!got && !got.touched && !got.clicked && fid === this.mainFrameId && !frame;
  }

  async hover(ref: string) {
    const p = await this.#showAt('hover', await this.point(ref), ref);
    await this.root.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: p.x, y: p.y });
    return p;
  }

  press(combo: string) {
    return pressKey(this.root, combo);
  }

  async type(ref: string, text: string, { clear = true, submit = false, noFocus = false } = {}) {
    const fid = this.frameForRef(ref);
    const info = await this.call(fid, 'info', [ref]);
    // noFocus: fill without focusing (a password manager that re-injects its menu on every focus)
    const direct = noFocus || info.tag === 'select' || ['date', 'time', 'datetime-local', 'month', 'week', 'color', 'range'].includes(info.type);
    const notes: string[] = [];
    if (direct) {
      await this.overlay?.show(this, { state: 'acting', label: actionLabel('type', info.name) });
      const res = await this.setValue(ref, text);
      notes.push(`set value ${JSON.stringify(res.value)}`);
    } else {
      // a second tap into an editor would move its caret and drop a pending style (Bold)
      const editing = this.touch && info.focused;
      try {
        const p = editing ? undefined : await this.click(ref, { verb: 'type' });
        if (p?.covered) notes.push(`covered by ${p.covered}`);
      } catch (e: any) {
        notes.push(e.message);
      }
      await this.call(fid, 'focus', [ref, { clear }]);
      await this.root.send('Input.insertText', { text });
    }
    if (submit) await this.press('Enter');
    return notes;
  }

  setValue(ref: string, value: string | string[]) {
    return this.call(this.frameForRef(ref), 'setValue', [ref, value]);
  }

  // select: native <select> -> set value; custom combobox -> behave like a user and verify the commit.
  async select(ref: string, value: string | string[]) {
    const fid = this.frameForRef(ref);
    const info = await this.call(fid, 'info', [ref]);
    if (info.tag === 'select' || Array.isArray(value)) return `= ${JSON.stringify((await this.setValue(ref, value)).value)}`;
    const want = String(value).toLowerCase().trim();
    const f = this.frames.get(fid)!;
    const st0 = await this.call(fid, 'comboState', [ref]);
    if (st0.editable) await this.type(ref, String(value), { clear: true });
    else await this.click(ref);
    await this.settle({ max: 1500 });
    const committed = async () => {
      const st = await this.call(fid, 'comboState', [ref]);
      return !st.expanded && st.value.toLowerCase().includes(want);
    };
    const opt = await this.call(fid, 'optionRef', [String(value), f.prefix]);
    if (opt) {
      await this.click(opt);
      await this.settle({ max: 1500 });
      if (await committed()) return `clicked option ${opt}`;
    }
    // keyboard fallback (some widgets ignore mouse on options)
    if (st0.editable || opt) {
      if (!st0.editable) await this.call(fid, 'focus', [ref]);
      for (let i = 1; i <= 60; i++) {
        await this.press('ArrowDown');
        const st = await this.call(fid, 'comboState', [ref]);
        if (st.active.toLowerCase() === want || (st.active && st.active.toLowerCase().includes(want))) {
          await this.press('Enter');
          await this.settle({ max: 1500 });
          if (await committed()) return `keyboard ArrowDown×${i} + Enter`;
          break;
        }
        if (!st.active && i > 3) break;
      }
    }
    const st = await this.call(fid, 'comboState', [ref]);
    throw new Error(
      `could not commit ${JSON.stringify(String(value))} (value now ${JSON.stringify(st.value)}${st.expanded ? ', list still open' : ''}); try snapshot + click option or keys`,
    );
  }

  /** inPage: the file bytes, sent into the page (extension mode, where the debugger may not read local files). */
  async upload(ref: string, files: string[], { inPage }: { inPage?: { name: string; type: string; base64: string }[] } = {}) {
    const fid = this.frameForRef(ref);
    const f = this.frames.get(fid)!;
    ref = (await this.call(fid, 'fileInputIn', [ref, f.prefix])) || ref;
    if (inPage) {
      const how = await this.call(fid, 'putFiles', [ref, inPage]);
      return how === 'input' ? 'files set in the page' : 'files dropped in the page';
    }
    const info = await this.call(fid, 'info', [ref]);
    if (info.tag === 'input' && info.type === 'file') {
      const obj = await this.call(fid, 'el', [ref], { byValue: false });
      await f.session.send('DOM.setFileInputFiles', { files, objectId: obj.objectId });
      return 'files set on input';
    }
    // drop zone: synthesize a native file drop
    const p = await this.point(ref);
    const data = { items: [], files, dragOperationsMask: 1 };
    for (const type of ['dragEnter', 'dragOver', 'drop']) {
      await this.root.send('Input.dispatchDragEvent', { type, x: p.x, y: p.y, data });
    }
    return 'files dropped';
  }

  async drag(fromRef: string, toRef: string, { position }: { position?: string } = {}) {
    // Scroll both into view first; measure without scrolling so nothing moves while the button is down.
    await this.point(toRef, { block: 'nearest' });
    await this.point(fromRef, { block: 'nearest' });
    const a = await this.point(fromRef, { noScroll: true });
    const b = await this.point(toRef, { position, noScroll: true });
    await this.#showAt('drag', a);
    const s = this.root;
    let intercepted: Json = null;
    const off = s.on('Input.dragIntercepted', ({ data }) => {
      intercepted = data;
    });
    await s.send('Input.setInterceptDrags', { enabled: true });
    let pressed = false;
    try {
      await s.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: a.x, y: a.y });
      await s.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: a.x, y: a.y, button: 'left', clickCount: 1 });
      pressed = true;
      for (let i = 1; i <= 5; i++) {
        await s.send('Input.dispatchMouseEvent', {
          type: 'mouseMoved',
          x: a.x + ((b.x - a.x) * i) / 5,
          y: a.y + ((b.y - a.y) * i) / 5,
          button: 'left',
          buttons: 1,
        });
      }
      await sleep(30);
      if (intercepted) {
        for (const type of ['dragEnter', 'dragOver', 'drop']) await s.send('Input.dispatchDragEvent', { type, x: b.x, y: b.y, data: intercepted });
      }
      await s.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: b.x, y: b.y, button: 'left', clickCount: 1 });
      pressed = false;
      return intercepted ? 'html5 drag' : 'mouse drag';
    } finally {
      off();
      // a drag stopped half way does not leave the button down
      if (pressed) await s.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: b.x, y: b.y, button: 'left', clickCount: 1 }).catch(() => {});
      // cleanup runs even after this call's deadline: it restores browser state, it does not act
      await outsideCall(() => s.send('Input.setInterceptDrags', { enabled: false })).catch(() => {});
    }
  }

  // ---- waiting ----
  async settle({ max = 3000 } = {}) {
    const t0 = Date.now();
    // 1. a navigation may be in flight: wait for the agent world of the new document
    await sleep(30);
    // 2. network quiet for 300ms (ignore long-lived requests older than 2s)
    let quietSince = Date.now();
    while (Date.now() - t0 < max) {
      const now = Date.now();
      let busy = 0;
      for (const id of this.inflight) {
        const e = this.network.get(id);
        if (!e) {
          this.inflight.delete(id);
          continue;
        }
        if (e.started === undefined) e.started = now;
        if (now - e.started < 2000) busy++;
      }
      if (busy) quietSince = now;
      if (now - quietSince >= 150 && this.mainFrame?.ctx) break;
      await sleep(40);
    }
    if (process.env.BBM_TRACE)
      console.error(`[settle] network ${Date.now() - t0}ms inflight=${[...this.inflight].map((id) => this.network.get(id)?.url).join(',')}`);
    // 3. DOM quiet
    try {
      await this.call(this.mainId, 'settle', [{ quiet: 100, max: Math.max(1500, max - (Date.now() - t0)) }]);
    } catch {}
    return Date.now() - t0;
  }

  async waitFor(opts: WaitOpts): Promise<{ ok: boolean; ms: number; frame?: string }> {
    const timeout = Math.min(opts.timeout ?? 10000, 60000);
    const t0 = Date.now();
    if (opts.url) {
      const re = new RegExp(opts.url.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*'));
      while (Date.now() - t0 < timeout) {
        if (re.test(this.mainFrame?.url || '')) break;
        await sleep(100);
      }
      if (!re.test(this.mainFrame?.url || '')) return { ok: false, ms: Date.now() - t0 };
    }
    if (opts.text || opts.gone || opts.ref) {
      while (Date.now() - t0 < timeout) {
        try {
          const fid = opts.ref ? this.frameForRef(opts.ref) : this.mainId;
          const r = await this.call(fid, 'waitFor', [{ text: opts.text, gone: opts.gone, ref: opts.ref, timeout: timeout - (Date.now() - t0) }]);
          if (r.ok) return { ok: true, ms: Date.now() - t0 };
          // text may live in a child frame
          if (opts.text && !opts.ref) {
            for (const f of this.frames.values()) {
              if (f.id === this.mainFrameId) continue;
              if (await this.call(f.id, 'hasText', [opts.text]).catch(() => false)) return { ok: true, ms: Date.now() - t0, frame: f.prefix };
            }
          }
          break;
        } catch (e: any) {
          if (/navigat|context|gone/i.test(e.message)) {
            await sleep(150);
            continue;
          }
          throw e;
        }
      }
      return { ok: false, ms: Date.now() - t0 };
    }
    return { ok: true, ms: Date.now() - t0 };
  }

  async navigate(url: string) {
    const loads = this.loads;
    const historyChanges = this.historyChanges;
    const history = url === 'back' || url === 'forward';
    const completion = { committed: false, restored: false, initiation: '' };
    // The current document can change history before Page.frameNavigated.
    const offStart = history
      ? this.root.on('Page.frameStartedNavigating', ({ frameId, navigationType }) => {
          if (frameId !== this.mainFrameId) return;
          if (!completion.initiation || navigationType === 'historyDifferentDocument') completion.initiation = navigationType;
        })
      : undefined;
    const off = history
      ? this.root.on('Page.frameNavigated', ({ frame, type }) => {
          if (frame.parentId || frame.id !== this.mainFrameId) return;
          if (type === 'BackForwardCacheRestore') completion.restored = true;
          else completion.committed = true;
        })
      : undefined;
    try {
      let newDoc = true;
      if (history) {
        const { currentIndex, entries } = await this.root.send('Page.getNavigationHistory');
        const e = entries[currentIndex + (url === 'back' ? -1 : 1)];
        if (!e) throw new Error(`no ${url} history entry`);
        await this.root.send('Page.navigateToHistoryEntry', { entryId: e.id });
      } else if (url === 'reload') {
        await this.root.send('Page.reload');
      } else {
        const res = await this.root.send('Page.navigate', { url });
        if (res.errorText) throw new Error(`navigation failed: ${res.errorText}`);
        newDoc = !!res.loaderId;
      }
      const tl = Date.now();
      if (newDoc) {
        if (history) {
          // Done when the new document loaded, the page came back from the back-forward cache, or a same-document
          // entry changed history. A new document's inline history changes do not count: once a new document
          // committed, or the traversal started as a different-document one, only DOMContentLoaded or a cache
          // restore ends the wait. Page.frameStartedNavigating needs Chrome 132+; without it the committed check
          // is the guard.
          const sameDocumentDone = () =>
            !completion.committed && !(completion.initiation && completion.initiation !== 'historySameDocument') && this.historyChanges > historyChanges;
          const historyDone = () => this.loads > loads || completion.restored || sameDocumentDone();
          while (!historyDone() && Date.now() - tl < 15000) await sleep(30);
        } else await this.waitLoad(loads);
      }
      if (process.env.BBM_TRACE) console.error(`[navigate] load ${Date.now() - tl}ms loads=${this.loads}`);
      await this.settle({ max: 3000 });
    } finally {
      offStart?.();
      off?.();
    }
  }

  // Wait until DOMContentLoaded fired after the given load counter.
  async waitLoad(since: number, timeout = 15000) {
    const t0 = Date.now();
    while (this.loads <= since && Date.now() - t0 < timeout) await sleep(30);
  }

  // area = what to capture in CSS px: a ref, clip {x, y, width, height} (viewport coordinates, as getBoundingClientRect
  // gives), the full page, or the viewport. padding grows ref/clip areas. scale 'fit' keeps the image at most
  // maxWidth device px wide; 'full' keeps every device pixel. Returned scale = image px per CSS px.
  async screenshot({ ref, clip: box, padding = 0, fullPage = false, marks = false, quality = 60, scale: mode = 'fit', maxWidth = 1280 }: ScreenshotOpts = {}) {
    if (marks) for (const f of this.frames.values()) await this.call(f.id, 'marks', [true]).catch(() => {});
    try {
      const params: Json = { format: 'jpeg', quality };
      const { cssLayoutViewport: vp, cssContentSize } = await this.root.send('Page.getLayoutMetrics');
      let area: { x: number; y: number; width: number; height: number } | undefined; // viewport coordinates, except fullPage (page coordinates)
      if (ref) {
        const fid = this.frameForRef(ref);
        await this.call(fid, 'point', [ref]);
        const r = await this.call(fid, 'rect', [ref]);
        const off = await this.frameOffset(fid);
        area = { x: r.x + off.x, y: r.y + off.y, width: r.w, height: r.h };
      } else if (box) {
        area = { x: box.x, y: box.y, width: box.width, height: box.height };
      }
      let clip;
      if (area) {
        const x = Math.max(0, area.x - padding),
          y = Math.max(0, area.y - padding);
        area = { x, y, width: Math.max(1, area.x + area.width + padding - x), height: Math.max(1, area.y + area.height + padding - y) };
        clip = { ...area, x: area.x + vp.pageX, y: area.y + vp.pageY };
        if (box) params.captureBeyondViewport = true; // a clip may reach below the fold
      } else if (fullPage) {
        clip = area = { x: 0, y: 0, width: cssContentSize.width, height: Math.min(cssContentSize.height, 8000) };
        params.captureBeyondViewport = true;
      } else {
        clip = { x: vp.pageX, y: vp.pageY, width: vp.clientWidth, height: vp.clientHeight };
        area = { x: 0, y: 0, width: vp.clientWidth, height: vp.clientHeight };
      }
      // maxWidth is in device pixels: on a 2x display a 1000-CSS-px viewport is 2000 px.
      const dpr =
        (await this.evaluate('devicePixelRatio')
          .then(Number)
          .catch(() => 1)) || 1;
      const s = mode === 'full' ? 1 : Math.min(1, maxWidth / (clip.width * dpr));
      params.clip = { ...clip, scale: s };
      await this.overlay?.hide(this, true); // bopbop's own pointer and glow are not part of the page
      const { data } = await this.root.send('Page.captureScreenshot', params);
      const scale = s * dpr;
      return {
        data,
        scale,
        width: Math.round(clip.width * scale),
        height: Math.round(clip.height * scale),
        area: { x: Math.round(area.x), y: Math.round(area.y), width: Math.round(area.width), height: Math.round(area.height), page: fullPage && !ref && !box },
        viewport: { w: vp.clientWidth, h: vp.clientHeight },
      };
    } finally {
      await this.overlay?.hide(this, false);
      if (marks) for (const f of this.frames.values()) await outsideCall(() => this.call(f.id, 'marks', [false])).catch(() => {}); // cleanup, also after the deadline
    }
  }

  // Evaluate JS in the page's main world (page globals visible). With ref: function receives the element.
  // A returned Promise is awaited (up to timeout ms); values JSON cannot carry are made readable (see NORM).
  async evaluate(expression: string, { ref, frame, timeout = 30000 }: { ref?: string; frame?: string; timeout?: number } = {}): Promise<string> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`eval timed out after ${timeout}ms (the page may still run it)`)), timeout);
    });
    try {
      return await Promise.race([this.#evaluate(expression, { ref, frame }), late]);
    } finally {
      clearTimeout(timer);
    }
  }

  async #evaluate(expression: string, { ref, frame }: { ref?: string; frame?: string }): Promise<string> {
    const fid = ref ? this.frameForRef(ref) : ((frame ? this.prefixes.get(frame) : null) ?? this.mainFrameId);
    const f = fid == null ? undefined : this.frames.get(fid);
    if (!f) throw new Error(`unknown frame ${frame}`);
    const isFn = /^\s*(async\s+)?(\([^)]*\)\s*=>|function\b|[a-zA-Z_$][\w$]*\s*=>)/.test(expression);
    const byValue = (objectId: string, body: string) =>
      f.session.send('Runtime.callFunctionOn', {
        objectId,
        functionDeclaration: `async function(){ ${NORM} return norm(${body}); }`,
        returnByValue: true,
        awaitPromise: true,
        userGesture: true,
      });
    if (ref) {
      const obj = await this.call(fid!, 'el', [ref], { byValue: false });
      const fn = isFn ? expression : `(el) => (${expression})`;
      return fmtEval(await byValue(obj.objectId, `await (${fn})(this)`));
    }
    // Evaluate as written; if the value is a function, call it (lets callers pass "() => ..."). Objects (a
    // Promise from fetch().then(), an async IIFE) are awaited and read back by value.
    let res = await f.session.send('Runtime.evaluate', {
      expression,
      contextId: f.mainCtx || undefined,
      returnByValue: false,
      awaitPromise: true,
      replMode: true,
      userGesture: true,
    });
    if (!res.exceptionDetails && res.result.type === 'function') res = await byValue(res.result.objectId, 'await this()');
    else if (!res.exceptionDetails && res.result.objectId) res = await byValue(res.result.objectId, 'await this').catch(() => res);
    return fmtEval(res);
  }
}

function fmtEval(res: Json): string {
  if (res.exceptionDetails) throw new Error((res.exceptionDetails.exception?.description || res.exceptionDetails.text).split('\n').slice(0, 3).join('\n'));
  const r = res.result;
  if (r.type === 'undefined') return 'undefined';
  if ('value' in r) return typeof r.value === 'string' ? r.value : JSON.stringify(r.value, null, 1);
  return r.description || r.type;
}
