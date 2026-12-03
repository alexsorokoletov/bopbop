// "Agent working" overlay, server side. The page part (src/page/overlay.js) draws the bopbop pointer, the status
// pill, the edge glow and the "<Agent> + bopbop is working" tab label in the tab's isolated world.
// Rule: every state the page shows has a LEASE. This driver renews it every second while the server is alive
// and the state is true; when renewals stop (server killed, link dropped), the page calms down and removes the
// overlay by itself. Messages like cancel/clear only make that faster.
import { inBackground, outsideCall } from './call.ts';

export type OverlayMode = 'full' | 'cursor' | 'off';

/** BBM_OVERLAY: off|0|false|no = no overlay, cursor = pointer and pill only, anything else = full (default). */
export function overlayMode(env: string | undefined): OverlayMode {
  const v = (env || '').trim().toLowerCase();
  if (['off', '0', 'false', 'no'].includes(v)) return 'off';
  return v === 'cursor' ? 'cursor' : 'full';
}

// initialize.clientInfo.name -> the short name in "<Agent> + bopbop is working"
const AGENTS: [RegExp, string][] = [
  [/^claude[- ]?(code|ai|desktop)?$/i, 'Claude'],
  [/codex/i, 'Codex'],
  [/cursor/i, 'Cursor'],
  [/gemini/i, 'Gemini'],
  [/windsurf|codeium/i, 'Windsurf'],
  [/copilot|visual studio code|vscode/i, 'Copilot'],
  [/^cline/i, 'Cline'],
  [/^zed/i, 'Zed'],
  [/goose/i, 'Goose'],
  [/opencode/i, 'OpenCode'],
];

/** Short agent name for the tab label; '' (no name: "bopbop is working") when the client gave none. */
export function agentName(name: string | undefined): string {
  const n = (name || '').trim();
  if (!n) return '';
  for (const [re, label] of AGENTS) if (re.test(n)) return label;
  // unknown: drop mcp/client/cli/agent words and a version, title case, at most 2 words and 16 characters
  const words = n
    .replace(/[-_.]?v?\d[\w.]*$/i, '')
    .replace(/[-_ ]?\b(mcp|client|cli|agent)\b/gi, ' ')
    .replace(/[-_]+/g, ' ')
    .trim()
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2);
  return words
    .map((w) => w[0].toUpperCase() + w.slice(1))
    .join(' ')
    .slice(0, 16);
}

const VERBS: Record<string, string> = {
  click: 'Clicking',
  type: 'Typing in',
  hover: 'Pointing at',
  drag: 'Dragging',
  select: 'Choosing',
  check: 'Checking',
  upload: 'Uploading to',
  scroll: 'Scrolling',
  read: 'Reading the page',
};

/** The pill text, at most 10 words: "Clicking 'Save changes'". */
export function actionLabel(verb: string, name?: string): string {
  const v = VERBS[verb] || verb;
  let n = (name || '').replace(/\s+/g, ' ').trim();
  if (!n) return v;
  const words = n.split(' ');
  if (words.length > 5) n = words.slice(0, 5).join(' ') + '…';
  if (n.length > 32) n = n.slice(0, 31) + '…';
  return `${v} '${n}'`;
}

/** What the driver needs from a tab: send one message to its page overlay. */
export interface OverlayTab {
  closed: boolean;
  /** 'missing' = the document has no overlay code (a new document); install = add it first. */
  ov(msg: Record<string, unknown>, install?: boolean): Promise<unknown>;
}
export interface OverlayEvent {
  state: 'acting' | 'thinking' | 'error' | 'idle';
  label?: string;
  x?: number;
  y?: number;
  rect?: { left: number; top: number; right: number; bottom: number; width: number; height: number };
  scan?: number;
  instant?: boolean;
}

const LEASE_MS = 3500; // the page: motion stops 1.8 s after the last renewal, "lost connection" at 3.5 s

export class Overlay {
  mode: OverlayMode;
  readonly startMode: OverlayMode;
  client = ''; // short agent name for the tab label
  beatMs: number;
  idleMs: number;
  #live = new Map<OverlayTab, { last: OverlayEvent; since: number }>();
  #calls = new Set<{ cancelled: boolean }>();
  #timer: ReturnType<typeof setInterval> | undefined;
  #seen = new WeakSet<OverlayTab>(); // tabs that got an overlay (it may still fade out after it left #live)
  #renewing = new Set<OverlayTab>(); // a renewal still waits for its page: that tab skips a beat

  constructor(mode: OverlayMode = 'full', { beatMs = 1000, idleMs = 10_000 } = {}) {
    this.mode = mode;
    this.startMode = mode;
    this.beatMs = beatMs;
    this.idleMs = idleMs; // thinking ends here: "Paused · idle", then the page removes it
  }

  get on() {
    return this.mode !== 'off';
  }

  /** Shows a state in a tab. An acting state with a point waits for the pointer (at most 300 ms, page side). */
  async show(tab: OverlayTab, ev: OverlayEvent) {
    if (!this.on || tab.closed) return;
    this.#live.set(tab, { last: ev, since: Date.now() });
    this.#seen.add(tab);
    this.#beat();
    // the page answers when the pointer is there (under 0.6 s); a page that hangs must not hold the action
    await this.#send(tab, { t: 'ev', ...ev, lease: LEASE_MS, client: this.client, mode: this.mode }, true, 1000);
  }

  /** The click pulse at the pointer. */
  click(tab: OverlayTab) {
    if (this.on && this.#live.has(tab)) void this.#send(tab, { t: 'click' });
  }

  /** Hides the overlay while a screenshot is taken (the page waits for the frame without it). */
  async hide(tab: OverlayTab, on: boolean) {
    if (this.#seen.has(tab)) await this.#send(tab, { t: 'hide', on }, false, 300);
  }

  /** A tool call starts; returns its token. */
  callStart() {
    const call = { cancelled: false };
    this.#calls.add(call);
    return call;
  }

  /** A tool call ended: the agent thinks now (the page goes calm at 5 s, the driver ends it at idleMs). */
  callEnd(tab?: OverlayTab | null, call?: { cancelled: boolean }) {
    this.#calls.delete(call ?? [...this.#calls][0]); // no token: any one call (in-process callers)
    if (call?.cancelled || !tab || !this.on) return;
    void this.show(tab, { state: 'thinking' });
  }

  /** Esc in the client (notifications/cancelled): "Stopped" in every tab, then gone. */
  async cancel() {
    for (const c of this.#calls) c.cancelled = true;
    await this.#endAll({ t: 'cancel' });
  }

  /** Exit, client gone: "Disconnected" in every tab, then gone. Waits at most 200 ms. */
  async clearAll() {
    await Promise.race([this.#endAll({ t: 'clear' }), new Promise((r) => setTimeout(r, 200))]);
  }

  /** emulate overlay=true|false */
  async set(on: boolean) {
    this.mode = on ? (this.startMode === 'off' ? 'full' : this.startMode) : 'off';
    if (!on) await this.#endAll({ t: 'off' });
  }

  /** emulate reset=true: back to the BBM_OVERLAY default. */
  async reset() {
    this.mode = this.startMode;
    if (!this.on) await this.#endAll({ t: 'off' });
  }

  /** Idle detach is about to release the tab's debugger: end its overlay now ("Paused · idle"), not by a lost lease. */
  async release(tab: OverlayTab) {
    if (this.#live.delete(tab)) await this.#send(tab, { t: 'ev', state: 'idle' }, false, 1000);
  }

  /** Stops the heartbeat and forgets the tabs; pages remove their overlays when the lease runs out. */
  stop() {
    clearInterval(this.#timer);
    this.#timer = undefined;
    this.#live.clear();
    this.#calls.clear();
  }

  async #endAll(msg: Record<string, unknown>) {
    const tabs = [...this.#live.keys()];
    this.#live.clear();
    await Promise.all(tabs.map((t) => this.#send(t, msg)));
  }

  #beat() {
    // outside any tool call: a call that passed its deadline must not stop the heartbeat (or start it as its own)
    this.#timer ??= outsideCall(() => setInterval(() => this.#tick(), this.beatMs));
    this.#timer.unref?.();
  }

  #tick() {
    // each tab on its own: a stalled page must not cost the other tabs their lease
    for (const [tab, st] of this.#live) {
      if (this.#renewing.has(tab)) continue;
      this.#renewing.add(tab);
      void this.#renew(tab, st).finally(() => this.#renewing.delete(tab));
    }
    if (!this.#live.size) {
      clearInterval(this.#timer);
      this.#timer = undefined;
    }
  }

  async #renew(tab: OverlayTab, st: { last: OverlayEvent; since: number }) {
    if (tab.closed) {
      this.#live.delete(tab);
      return;
    }
    if (!this.#calls.size && Date.now() - st.since >= this.idleMs) {
      this.#live.delete(tab);
      await this.#send(tab, { t: 'ev', state: 'idle' }, false, 1000);
      return;
    }
    const r = await this.#send(tab, { t: 'renew', lease: LEASE_MS }, false, 1000);
    // a new document (navigation): show the last state there, without travel
    if (r === 'missing' && this.#live.get(tab) === st)
      await this.#send(tab, { t: 'ev', ...st.last, instant: true, lease: LEASE_MS, client: this.client, mode: this.mode }, true, 1000);
    else if (r === false) this.#live.delete(tab); // the page ended it (lost, idle): never bring it back
  }

  /** One message; never throws. maxMs: stop waiting for the page after that long (it may be stalled). */
  async #send(tab: OverlayTab, msg: Record<string, unknown>, install = false, maxMs = 0) {
    // background: the heartbeat is not agent activity, so it does not keep the tab's debugger attached (idle detach)
    const sent = outsideCall(() => inBackground(() => tab.ov(msg, install))).catch(() => undefined);
    if (!maxMs) return sent;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<undefined>((r) => (timer = setTimeout(() => r(undefined), maxMs)));
    try {
      return await Promise.race([sent, late]);
    } finally {
      clearTimeout(timer);
    }
  }
}
