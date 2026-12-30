// better-browser-mcp relay (MV3 service worker).
// Connects to local MCP servers over ws://127.0.0.1:<port> and speaks raw CDP JSON.
// It emulates the browser-level Target.* domain with chrome.tabs + chrome.debugger, so the
// server's CDP adapter works unchanged. Each server is one session on its own port (base port
// + 0..SLOTS-1): a session sees only the tabs it created (its Agent group). No cloud path.

const DEFAULT_PORT = 9333;
const SLOTS = 30; // parallel sessions (the server's SLOTS too)
const PROTOCOL = '1.3';
// A port with no server is retried after 1 s, 2 s, 4 s … up to max: Chrome logs every refused WebSocket as an extension
// error. max is also the longest a newly started server waits to pair. Tests shorten it (globalThis.bbmBackoff).
// Servers take the first free port, so live ones sit at the low slots: we try only up to 2 slots past the highest
// live one. Every `sweep` ms (also after a service-worker restart, which forgets what was live) we also try the
// other slots, one per tick.
const backoff = { min: 1000, max: 10000, sweep: 5 * 60_000, nativeAsk: 10_000 };

// CDP params and results pass through untouched.
type Json = any;

const tabSession = (tabId: number) => `tab-${tabId}`;

// Text from outside (agent, page title, folder): one line, no control characters.
const clean = (t: string, n: number) =>
  t
    // oxlint-disable-next-line no-control-regex -- removing control characters is the point
    .replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, n);

// ---- pairing: mutual HMAC challenge-response; the token never crosses the wire ----
const hex = (buf: ArrayBuffer | Uint8Array) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
async function hmac(token: string, msg: string) {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(token), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return hex(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(msg)));
}

type GroupColor = `${chrome.tabGroups.Color}`; // 'purple', 'green', ...

// Our own pages (popup, options) are the user's side: script in them can use every extension API and answer tab
// requests. Agents must never open or drive them. Chrome already keeps the debugger off other extensions' pages.
// The URL as Chrome will read it: the tabs API resolves a relative one against this extension.
function resolvedUrl(url: unknown): string {
  if (typeof url !== 'string') throw new Error('blocked: the URL must be text');
  try {
    return new URL(url, chrome.runtime.getURL('/')).href;
  } catch {
    throw new Error(`blocked: invalid URL ${url.slice(0, 100)}`);
  }
}
// Chrome skips blanks after view-source: and the like, so drop them before looking at the scheme.
const isExtensionUrl = (url: string) => /^(view-source:|blob:|filesystem:)*chrome-extension:/i.test(resolvedUrl(url).replace(/\s|%(0[9acd]|20)/gi, ''));
function refuseExtensionUrl(...urls: (string | undefined)[]) {
  if (urls.some((u) => u && isExtensionUrl(u))) throw new Error('blocked: agents cannot open or control extension pages');
}
// Back and forward reach the tab's history, with scripts the agent registered before: no extension page may be in it.
async function refuseExtensionHistory(tabId: number) {
  const { entries } = (await chrome.debugger.sendCommand({ tabId }, 'Page.getNavigationHistory')) as { entries: { url: string }[] };
  if (entries.some((e) => e.url && isExtensionUrl(e.url)))
    throw new Error('blocked: this tab has an extension page in its history. Ask the user to open the site in a new tab and share that one');
}

class Session {
  slot: number;
  ws: WebSocket | null;
  ready: boolean;
  agentTabs: Set<number>;
  attached: Set<number>;
  childSession: Map<string, number>;
  discover: boolean;
  agentWindowId: number | null;
  keepTabs: boolean;
  label: string;
  project = ''; // Bbm.setLabel: the server's folder name, shown to the user next to the title
  instance = ''; // the server process on this slot: the same after a reconnect, another for a new server
  saysUse = false; // the server reports the agent's activity (Bbm.used); an older one does not: then any command counts
  lastUsed = 0; // the agent's last command to a tab (0 = none yet)
  color: GroupColor;
  lastAgentInput: number;
  touched: Set<number>;
  shared: Set<number>;
  groupByWindow: Map<number, number>;
  retryDelay = backoff.min;
  nextTry = 0; // no connect attempt before this time
  attemptTimes: number[] = []; // recent attempts, for tests

  constructor(slot: number) {
    this.slot = slot;
    this.ws = null;
    this.ready = false;
    this.agentTabs = new Set(); // tab ids this session created or adopted
    this.attached = new Set(); // tab ids with chrome.debugger attached
    this.childSession = new Map(); // OOPIF child sessionId -> tabId
    this.discover = false;
    this.agentWindowId = null; // opt-in agent window (Target.createTarget newWindow)
    this.keepTabs = false; // Bbm.configure: keep agent tabs when the session ends
    this.lastAgentInput = 0; // popups are adopted only right after the agent's own input
    this.touched = new Set(); // agent tabs the user activated: kept (ungrouped) at session end
    this.shared = new Set(); // the user's own tabs the user gave this session (group drag, toolbar): never closed
    this.groupByWindow = new Map(); // windowId -> groupId (one group per window: grouping moves tabs)
    this.label = ''; // Bbm.setLabel: group title "Agent:<label>" instead of "Agent N"
    this.color = 'purple'; // Bbm.setLabel: the agent's group color
  }

  get title() {
    if (this.label) return `Agent:${this.label}`;
    return this.slot === 0 ? 'Agent' : `Agent ${this.slot + 1}`;
  }

  send(msg: Json) {
    if (this.ws?.readyState === 1 && this.ready) this.ws.send(JSON.stringify(msg));
  }

  tabOf(sessionId: string | undefined) {
    if (!sessionId) return undefined;
    return sessionId.startsWith('tab-') ? +sessionId.slice(4) : this.childSession.get(sessionId);
  }

  targetInfo(tab: chrome.tabs.Tab) {
    return {
      targetId: String(tab.id),
      type: 'page',
      title: tab.title || '',
      url: tab.url || tab.pendingUrl || 'about:blank',
      attached: this.attached.has(tab.id!),
      shared: this.shared.has(tab.id!),
      openerId: tab.openerTabId != null && this.agentTabs.has(tab.openerTabId) ? String(tab.openerTabId) : undefined,
      browserContextId: 'default',
    };
  }

  async addToGroup(tabId: number) {
    selfGrouping.add(tabId); // Chrome reports the group change before we know the new group id
    try {
      const { windowId } = await chrome.tabs.get(tabId);
      const existing = this.groupByWindow.get(windowId);
      if (existing != null) {
        try {
          await chrome.tabs.group({ groupId: existing, tabIds: [tabId] });
          return;
        } catch {
          this.groupByWindow.delete(windowId);
        }
      }
      // After a service-worker restart we forget our groups: join this window's group with our title and color
      // (not another live session's) instead of making a second "Agent:CT2".
      const live = new Set(sessions.flatMap((x) => [...x.groupByWindow.values()]));
      const same = (await chrome.tabGroups.query({ windowId, color: this.color, title: this.title })).find((g) => !live.has(g.id));
      if (same) {
        await chrome.tabs.group({ groupId: same.id, tabIds: [tabId] });
        this.groupByWindow.set(windowId, same.id);
        return;
      }
      const groupId = await chrome.tabs.group({ tabIds: [tabId], createProperties: { windowId } });
      this.groupByWindow.set(windowId, groupId);
      await chrome.tabGroups.update(groupId, { title: this.title, color: this.color });
      await rememberColored(this.title, this.color);
    } catch {
      /* groups unsupported (e.g. headless): ignore */
    } finally {
      selfGrouping.delete(tabId);
    }
  }

  // A plain agent tab goes to the user's window, never the agent window (Chrome's default is the last focused one,
  // which is the agent window when the user clicked it, or in a headless browser that has no focus).
  async userWindow(): Promise<number | undefined> {
    if (this.agentWindowId == null) return undefined;
    const wins = await chrome.windows.getAll({ windowTypes: ['normal'] });
    const others = wins.filter((w) => w.id !== this.agentWindowId);
    return (others.find((w) => w.focused) ?? others.at(-1))?.id;
  }

  // The opt-in agent window: created unfocused once, reused while open. The user's window and active tab stay as they are.
  async openInAgentWindow(url: string): Promise<chrome.tabs.Tab> {
    const win = this.agentWindowId != null && (await chrome.windows.get(this.agentWindowId).catch(() => null));
    if (win) return chrome.tabs.create({ windowId: this.agentWindowId!, url, active: true });
    const w = (await chrome.windows.create({ url, focused: false }))!;
    this.agentWindowId = w.id ?? null;
    return w.tabs![0];
  }

  get live() {
    return this.ws?.readyState === 1 && this.ready;
  }

  // After a worker restart the server names itself only with the agent's next call. A request that waits for the user
  // knows the name already.
  restoreIdentity() {
    this.lastUsed ||= lastUsed[this.instance] ?? 0;
    dropRequests((r) => r.slot === this.slot && r.instance !== this.instance);
    const r = [...requests.values()].find((x) => x.slot === this.slot);
    if (!r || this.label) return;
    this.label = r.agent.replace(/^Agent:/, '');
    this.project = r.project;
    this.color = r.color;
    void refreshMenu();
  }

  // The user gives one of their tabs to this session (dragged into its group, or the toolbar button).
  share(tab: chrome.tabs.Tab) {
    if (owner.has(tab.id!)) return;
    dropRequests((r) => r.slot === this.slot && r.instance === this.instance && tabMatches(tab.url, r.match)); // answered
    this.shared.add(tab.id!);
    this.adopt(tab);
    paintTab(tab.id!, this);
    void saveShared();
    void refreshMenu();
  }

  // The user takes a shared tab back: the debugger lets go and the agent loses it. The tab stays open.
  unshare(tabId: number) {
    if (!this.shared.delete(tabId)) return;
    if (this.attached.delete(tabId)) chrome.debugger.detach({ tabId }).catch(() => {});
    for (const [sid, t] of this.childSession) if (t === tabId) this.childSession.delete(sid);
    this.agentTabs.delete(tabId);
    this.touched.delete(tabId);
    owner.delete(tabId);
    paintTab(tabId);
    if (this.discover) this.send({ method: 'Target.targetDestroyed', params: { targetId: String(tabId) } });
    void saveShared();
    void refreshMenu();
  }

  // The agent asks for one of the user's tabs: the toolbar badge and popup, and a notification, offer the best match.
  // The agent gets the same empty answer either way: it never learns which tabs are open.
  async requestTab(match: string, reason: string) {
    match = clean(match, 100).toLowerCase();
    if (!match) throw new Error('match is required');
    reason = clean(reason, 120);
    const { instance } = this;
    await requestsLoaded;
    const tab = await matchingTab(match);
    if (!this.live || this.instance !== instance) throw new Error('the agent left'); // while we looked
    noteUse(this);
    void refreshMenu(); // the agent sends the user to the menu now: it comes first there
    const message = tab
      ? `Share "${clean(tab.title || '', 80)}" (${new URL(tab.url!).hostname})?${reason ? `\nAgent says: ${reason}` : ''}`
      : `Open a tab you want to share, then right-click the page and choose "Share this tab with ${this.title}".\nAgent says: ${reason ? `${reason} ` : ''}(site: ${match})`;
    const id = `req-${this.slot}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    dropRequests((r) => r.slot === this.slot); // one pending request per agent: the new one replaces it
    requests.set(id, {
      id,
      slot: this.slot,
      instance: this.instance,
      agent: this.title,
      color: this.color,
      project: this.project,
      match,
      reason,
      at: Date.now(),
      tabId: tab?.id,
      origin: tab ? new URL(tab.url!).origin : undefined,
      message,
    });
    requestsChanged();
    // No requireInteraction: Chrome on macOS sends those through a helper app with its own permission, often off.
    // The badge is what stays. The request waits in the popup even if the system shows no notification.
    await chrome.notifications
      .create(id, {
        type: 'basic',
        iconUrl: chrome.runtime.getURL('icons/icon-128.png'),
        title: requestTitle(this.title),
        message,
        priority: 2,
        ...(tab ? { buttons: [{ title: 'Share' }, { title: 'Not now' }] } : {}),
      })
      .catch(() => {});
    return { popup: true }; // the server may point the user to the icon; the same with or without a matching tab
  }

  adopt(tab: chrome.tabs.Tab) {
    this.agentTabs.add(tab.id!);
    owner.set(tab.id!, this);
    if (this.discover) this.send({ method: 'Target.targetCreated', params: { targetInfo: this.targetInfo(tab) } });
  }

  // Every targetId must be a tab this session created (or a popup of one). User tabs are never touched.
  own(targetId: string) {
    const tabId = +targetId;
    if (!this.agentTabs.has(tabId)) throw new Error('not an agent tab');
    return tabId;
  }

  async browserCommand(method: string, params: Json = {}): Promise<Json> {
    switch (method) {
      case 'Target.setDiscoverTargets':
        this.discover = !!params.discover;
        return {};
      case 'Bbm.used':
        return {};
      case 'Bbm.requestTab':
        return this.requestTab(String(params.match || ''), String(params.reason || ''));
      case 'Bbm.configure':
        this.keepTabs = !!params.keepTabs;
        return {};
      case 'Bbm.setLabel': {
        const [previous, previousColor] = [this.label, this.color];
        this.project = clean(String(params.project || ''), 40); // an older server sends none
        this.label = String(params.label || '').slice(0, 40); // checked by the server (1-5 graphemes)
        this.color = params.color || 'purple'; // checked by the server (one of Chrome's colors)
        try {
          for (const [windowId, groupId] of this.groupByWindow) {
            const group = await chrome.tabGroups.update(groupId, { title: this.title, color: this.color }).catch((e: Error) => {
              // the user closed or ungrouped it: forget it; the next agent tab makes a new group with the new name
              if (/No group with id/.test(e.message)) return null;
              throw e;
            });
            if (group === null) {
              this.groupByWindow.delete(windowId);
              continue;
            }
            if (group?.title !== this.title) throw new Error('Chrome did not apply the tab group title');
          }
          if (this.groupByWindow.size) await rememberColored(this.title, this.color);
        } catch (e) {
          [this.label, this.color] = [previous, previousColor];
          throw e;
        }
        await requestsLoaded;
        // the name in a waiting request and its notification follows a rename
        for (const r of requests.values()) {
          if (r.slot !== this.slot || r.instance !== this.instance) continue;
          r.message = r.message.replace(`Share this tab with ${r.agent}"`, () => `Share this tab with ${this.title}"`);
          Object.assign(r, { agent: this.title, color: this.color });
          void chrome.notifications.update(r.id, { title: requestTitle(r.agent), message: r.message }).catch(() => {});
        }
        requestsChanged();
        for (const id of this.shared) paintTab(id, this);
        void refreshMenu(); // the menu names the group
        return { groupsUpdated: this.groupByWindow.size, color: this.color };
      }
      case 'Bbm.clearForeignFrames':
        await clearForeignFrames(this.own(params.targetId));
        return {};
      case 'Bbm.resizeWindow': {
        // Only the agent's own window (BBM_WINDOW=agent): never resize the user's window.
        const tab = await chrome.tabs.get(this.own(params.targetId));
        if (tab.windowId !== this.agentWindowId) throw new Error('window resize works only for the agent window (BBM_WINDOW=agent); use responsive emulation');
        await chrome.windows.update(tab.windowId, { width: params.width, height: params.height, state: 'normal' });
        return {};
      }
      case 'Target.getTargets': {
        const tabs = await chrome.tabs.query({});
        return { targetInfos: tabs.filter((t) => this.agentTabs.has(t.id!)).map((t) => this.targetInfo(t)) };
      }
      case 'Target.createTarget': {
        const url = resolvedUrl(params.url || 'about:blank');
        refuseExtensionUrl(url);
        const tab = params.newWindow
          ? await this.openInAgentWindow(url)
          : await chrome.tabs.create({ url, active: !params.background, windowId: await this.userWindow() });
        if (params.newWindow || !params.background) selfActivated.set(tab.id!, Date.now());
        this.adopt(tab); // before grouping: a tab joining our group unowned would count as shared by the user
        await this.addToGroup(tab.id!);
        return { targetId: String(tab.id) };
      }
      case 'Bbm.duplicateTarget': {
        // Chrome's Duplicate copies sessionStorage. It activates the copy: give the user's window its active tab back.
        const src = await chrome.tabs.get(this.own(params.targetId));
        const [prev] = await chrome.tabs.query({ active: true, windowId: src.windowId });
        const tab = await chrome.tabs.duplicate(src.id!);
        if (!tab?.id) throw new Error('duplicate failed');
        selfActivated.set(tab.id, Date.now());
        if (params.background && prev?.id != null && prev.id !== tab.id) await chrome.tabs.update(prev.id, { active: true });
        this.adopt(tab);
        await this.addToGroup(tab.id);
        return { targetId: String(tab.id) };
      }
      case 'Target.closeTarget':
        this.own(params.targetId);
        if (this.shared.has(+params.targetId)) {
          // the user's tab: given back, never closed
          this.unshare(+params.targetId);
          await chrome.tabs.ungroup(+params.targetId).catch(() => {});
        } else await chrome.tabs.remove(+params.targetId);
        return { success: true };
      case 'Target.activateTarget': {
        this.own(params.targetId);
        // Switches the active tab inside its window only; never focuses a window (that steals the user's focus).
        selfActivated.set(+params.targetId, Date.now());
        await chrome.tabs.update(+params.targetId, { active: true });
        return {};
      }
      case 'Target.attachToTarget': {
        const tabId = this.own(params.targetId);
        const link = this.ws;
        const { url, pendingUrl } = await chrome.tabs.get(tabId);
        refuseExtensionUrl(url, pendingUrl);
        // Always attach: our 'attached' set can lag behind a detach Chrome has not reported yet.
        const attach = () =>
          chrome.debugger.attach({ tabId }, PROTOCOL).catch((e: Error) => {
            if (!/already attached/i.test(e.message)) throw e;
          });
        try {
          await attach();
        } catch (e: any) {
          // Chrome refuses the debugger while another extension's frame (a password manager menu) is in the page.
          if (!FOREIGN_FRAME.test(e.message)) throw e;
          const ids = await clearForeignFrames(tabId);
          await attach().catch((e2: Error) => {
            throw foreignFrameError(e2, ids);
          });
        }
        try {
          await refuseExtensionHistory(tabId);
          const now = await chrome.tabs.get(tabId); // it may have moved during the check
          refuseExtensionUrl(now.url, now.pendingUrl);
          if (this.ws !== link || !this.agentTabs.has(tabId)) throw new Error('the tab was taken back');
        } catch (e) {
          this.attached.delete(tabId);
          // another agent may have the tab by now, with the same debugger
          if (!sessions.some((s) => s.attached.has(tabId))) await chrome.debugger.detach({ tabId }).catch(() => {});
          throw e;
        }
        this.attached.add(tabId);
        return { sessionId: tabSession(tabId) };
      }
      case 'Target.detachFromTarget': {
        // The server lets go of an idle tab (the yellow infobar goes away); it attaches again on its next command.
        const tabId = this.own(params.targetId);
        for (const [sid, t] of this.childSession) if (t === tabId) this.childSession.delete(sid);
        if (this.attached.delete(tabId)) await chrome.debugger.detach({ tabId }).catch(() => {});
        return {};
      }
      default:
        throw new Error(`${method} is not supported by the extension relay`);
    }
  }

  async onMessage(raw: string) {
    const { id, method, params, sessionId } = JSON.parse(raw);
    try {
      let result;
      if (/^(Input\.|Runtime\.(evaluate|callFunctionOn))/.test(method)) this.lastAgentInput = Date.now();
      if (method === 'Bbm.used') this.saysUse = true;
      if (method === 'Bbm.used' || method === 'Target.createTarget' || (sessionId && !this.saysUse)) noteUse(this);
      if (!sessionId) result = await this.browserCommand(method, params);
      else {
        const tabId = this.tabOf(sessionId);
        if (tabId == null || !this.agentTabs.has(tabId)) throw new Error(`unknown session ${sessionId}`);
        // Only after Target.attachToTarget checked the tab: the debugger is on before that check ends.
        if (!this.attached.has(tabId)) throw new Error(`Debugger is not attached to the tab with id: ${tabId}.`);
        const { url, pendingUrl, windowId } = await chrome.tabs.get(tabId);
        refuseExtensionUrl(url, pendingUrl);
        if (method === 'Page.navigate') {
          params.url = resolvedUrl(params?.url); // Chrome gets exactly what we checked
          refuseExtensionUrl(params.url);
        }
        if (method === 'Page.navigateToHistoryEntry') await refuseExtensionHistory(tabId);
        if (method === 'Page.captureScreenshot') {
          const { state } = await chrome.windows.get(windowId);
          if (state === 'minimized') throw new Error('The tab’s browser window is minimized. Ask the user to restore the window, then retry the screenshot.');
        }
        const target: chrome.debugger.DebuggerSession = sessionId.startsWith('tab-') ? { tabId } : { tabId, sessionId };
        // Chrome refuses commands while another extension's frame is in the page (it can appear on any load):
        // remove it and send the command once more.
        result = await chrome.debugger.sendCommand(target, method, params || {}).catch(async (e: Error) => {
          if (!FOREIGN_FRAME.test(e.message)) throw e;
          const ids = await clearForeignFrames(tabId);
          return chrome.debugger.sendCommand(target, method, params || {}).catch((e2: Error) => {
            throw foreignFrameError(e2, ids);
          });
        });
      }
      this.send({ id, result: result || {} });
    } catch (e: any) {
      this.send({ id, error: { code: -32000, message: e.message || String(e) } });
    }
  }

  // A failed connect doubles the wait before the next attempt; a pairing (or a new token/port) resets it.
  backOff() {
    this.nextTry = Date.now() + this.retryDelay;
    this.retryDelay = Math.min(this.retryDelay * 2, backoff.max);
  }
  resetBackoff(delay = 0) {
    this.retryDelay = backoff.min;
    this.nextTry = Date.now() + delay;
  }

  async connect(basePort: number, token: string) {
    if (this.ws && this.ws.readyState <= 1) return;
    if (Date.now() < this.nextTry) return;
    this.attemptTimes = [...this.attemptTimes.slice(-49), Date.now()];
    let sock: WebSocket;
    try {
      sock = new WebSocket(`ws://127.0.0.1:${basePort + this.slot}/extension`);
    } catch {
      return;
    }
    this.ws = sock;
    this.ready = false;
    const nonce = hex(crypto.getRandomValues(new Uint8Array(16)));
    let stage = 'hello';
    sock.onopen = () => {
      const manifest = chrome.runtime.getManifest();
      sock.send(JSON.stringify({ type: 'hello', nonce, build: manifest.version_name || manifest.version }));
    };
    sock.onmessage = async (e) => {
      if (this.ready) return this.onMessage(e.data);
      let m;
      try {
        m = JSON.parse(e.data);
      } catch {
        return sock.close();
      }
      if (stage === 'hello' && m.type === 'hello') {
        // The server must prove it knows the token before we run anything. A wrong proof may mean the server's
        // token changed: ask the native host for the current one (a new token reconnects through storage.onChanged).
        if (m.proof !== (await hmac(token, `server:${nonce}`))) {
          void tokenFromNativeHost(token);
          return sock.close();
        }
        stage = 'auth';
        sock.send(JSON.stringify({ type: 'auth', proof: await hmac(token, `ext:${m.nonce}`) }));
      } else if (stage === 'auth' && m.type === 'ready') {
        // An older server sends no instance: its requests end with this link and this worker.
        this.instance = typeof m.instance === 'string' && m.instance ? m.instance : `local-${crypto.randomUUID()}`;
        this.ready = true;
        void requestsLoaded.then(() => this.restoreIdentity());
        void refreshMenu();
        this.resetBackoff();
      } else sock.close();
    };
    sock.onclose = () => {
      if (this.ws !== sock) return;
      const wasReady = this.ready;
      this.ws = null;
      this.ready = false;
      if (wasReady) {
        this.resetBackoff(backoff.min); // the server left (e.g. /mcp restarts it): its next one comes soon
        void this.end();
      } else this.backOff();
    };
    sock.onerror = () => {};
  }

  // Session end: release the debugger (the yellow infobar goes away); close the untouched agent tabs,
  // keep (ungrouped) the ones the user looked at or pinned.
  async end() {
    dropRequests((r) => r.slot === this.slot);
    this.lastUsed = 0;
    this.saysUse = false;
    this.project = ''; // the next server on this slot is another one
    for (const tabId of this.attached) chrome.debugger.detach({ tabId }).catch(() => {});
    this.attached.clear();
    this.childSession.clear();
    if (this.keepTabs) return; // tabs stay open and stay this slot's agent tabs for its next session
    const ids = [...this.agentTabs];
    this.agentTabs.clear();
    this.groupByWindow.clear();
    this.agentWindowId = null;
    this.label = '';
    this.color = 'purple';
    for (const id of ids) {
      owner.delete(id);
      const tab = await chrome.tabs.get(id).catch(() => null);
      if (!tab) continue;
      if (this.shared.has(id)) paintTab(id);
      if (this.touched.has(id) || this.shared.has(id) || tab.pinned) await chrome.tabs.ungroup(id).catch(() => {});
      else await chrome.tabs.remove(id).catch(() => {});
    }
    this.touched.clear();
    this.shared.clear();
    void saveShared();
    void refreshMenu();
  }
}

// Agent tabs only: blur the focused field (managers close their menu on blur) and remove other extensions' iframes.
// Extensions whose frames show up in pages, by Web Store id: named in the error when a frame cannot be removed.
const KNOWN_EXTENSIONS: Record<string, string> = {
  aeblfdkhhhdcdjpifhhbdiojplfjncoa: '1Password',
  nngceckbapebfimnlniiiahkandclblb: 'Bitwarden',
  hdokiejnpimakedhajhdlcegeplioahd: 'LastPass',
  fdjamakpfbbddfjaooikfcpapjohcfmg: 'Dashlane',
  kbfnbcaeplbcioakkpcpgfkobkghlhen: 'Grammarly',
};

const FOREIGN_FRAME = /Cannot access a chrome-extension/;

/** The extension's frame came back after we removed it: name the extension and say what the user can do. */
function foreignFrameError(e: Error, ids: string[]) {
  const names = ids.map((id) => KNOWN_EXTENSIONS[id] || `another extension (id ${id})`).join(', ') || 'another extension';
  return new Error(
    `${e.message}: ${names} keeps adding its own frame to this page, and Chrome does not let bopbop control a page with another extension's frame. Turn that extension off for this site, or close this tab (tabs action=close) and open another`,
  );
}

/** Removes other extensions' frames from an agent tab (Chrome keeps the debugger off a page that has one). Frames
 *  inside a shadow root, even a closed one (1Password's sign-in helper), go with their host element. Returns the
 *  ids of the extensions whose frames were found. */
async function clearForeignFrames(tabId: number): Promise<string[]> {
  const [res] = await chrome.scripting
    .executeScript({
      target: { tabId },
      func: (own) => {
        (document.activeElement as HTMLElement | null)?.blur?.();
        const ids = new Set<string>();
        const walk = (root: Document | ShadowRoot, host: Element | null) => {
          for (const el of root.querySelectorAll('*')) {
            if (el instanceof HTMLIFrameElement && el.src.startsWith('chrome-extension://') && !el.src.startsWith(own)) {
              ids.add(new URL(el.src).host);
              (host || el).remove();
              continue;
            }
            const shadow = chrome.dom.openOrClosedShadowRoot(el as HTMLElement);
            if (shadow) walk(shadow, host || el);
          }
        };
        walk(document, null);
        return [...ids];
      },
      args: [chrome.runtime.getURL('')],
    })
    .catch(() => []);
  await new Promise((r) => setTimeout(r, 100));
  return res?.result || [];
}

const sessions = Array.from({ length: SLOTS }, (_, i) => new Session(i));
const owner = new Map<number, Session>(); // tabId -> Session
const selfActivated = new Map<number, number>(); // tabId -> time an agent activated it (not the user)
const windowOpened = new Map<number, number[]>(); // agent tabId -> times its page opened a window (CDP Page.windowOpen)

chrome.debugger.onEvent.addListener((source, method, params: Json) => {
  const s = owner.get(source.tabId!);
  if (!s) return;
  if (method === 'Page.downloadWillBegin') announce(params.url, s, source.tabId!);
  if (method === 'Page.windowOpen') windowOpened.set(source.tabId!, [...(windowOpened.get(source.tabId!) || []), Date.now()]);
  if (method === 'Target.attachedToTarget') s.childSession.set(params.sessionId, source.tabId!);
  if (method === 'Target.detachedFromTarget') s.childSession.delete(params.sessionId);
  s.send({ method, params, sessionId: source.sessionId || tabSession(source.tabId!) });
});

chrome.debugger.onDetach.addListener((source) => {
  const s = owner.get(source.tabId!);
  if (!s) return;
  s.attached.delete(source.tabId!);
  s.send({ method: 'Target.detachedFromTarget', params: { sessionId: tabSession(source.tabId!), targetId: String(source.tabId) } });
});

// Popups opened by agent tabs join the opener's session, but only right after that session's own input, and only
// when the page itself opened a window (window.open, a target=_blank link, a form). Chrome also gives an opener to
// a tab the user opens with Cmd+T or from the address bar while an agent tab is active: that tab stays the user's.
async function adoptPopup(tab: chrome.tabs.Tab) {
  const opener = tab.openerTabId;
  const s = opener != null && owner.get(opener);
  if (!s || Date.now() - s.lastAgentInput > 3000) return;
  // Each window the page opened adopts one tab.
  const take = () => {
    const opens = (windowOpened.get(opener) || []).filter((t) => Date.now() - t < 3000);
    windowOpened.set(opener, opens.slice(1));
    return opens.length > 0;
  };
  if (!take()) {
    await new Promise((r) => setTimeout(r, 300)); // the CDP event may come after onCreated
    if (!take()) return;
  }
  s.adopt(tab);
  await s.addToGroup(tab.id!);
}
chrome.tabs.onCreated.addListener((tab) => void adoptPopup(tab));
// A download is an agent's only when it starts right after that agent's input AND comes from one of its tabs:
// the user's downloads stay private. Proof of the tab: the agent tab announced the download on its debugger
// session (Page.downloadWillBegin, with the URL; covers blob: exports with no referrer, as Bing makes), or the
// referrer / the URL of a file opened directly is an agent tab's page. Never by origin alone: a user tab on the
// same site would match.
const downloadOwner = new Map<number, Session>(); // download id -> session
const announced = new Map<string, { s: Session; tabId: number; at: number }>(); // download URL -> agent tab that announced it
const ANNOUNCE_MS = 3000; // Chrome creates the download milliseconds after the announcement
function announce(url: string, s: Session, tabId: number) {
  for (const [u, a] of announced) if (Date.now() - a.at > ANNOUNCE_MS) announced.delete(u);
  announced.set(url, { s, tabId, at: Date.now() });
}
chrome.tabs.onRemoved.addListener((tabId) => {
  for (const [u, a] of announced) if (a.tabId === tabId) announced.delete(u);
});
const pageKey = (url: string | undefined) => (url || '').replace(/#.*/, '');
function announcedBy(d: chrome.downloads.DownloadItem) {
  for (const url of [d.url, d.finalUrl]) {
    const a = url ? announced.get(url) : undefined;
    // and the agent acted just before (an export may take a few seconds to build): a download the user
    // starts in an idle agent tab stays private
    if (a && Date.now() - a.at < ANNOUNCE_MS && Date.now() - a.s.lastAgentInput < 10_000) {
      announced.delete(url);
      return a.s;
    }
  }
  return undefined;
}
async function downloadSession(d: chrome.downloads.DownloadItem) {
  // the announcement usually comes first; give it a moment if not
  for (let i = 0; i < 6; i++) {
    const by = announcedBy(d);
    if (by) return by;
    await new Promise((r) => setTimeout(r, 100));
  }
  const recent = sessions.filter((x) => Date.now() - x.lastAgentInput < 3000).sort((a, b) => b.lastAgentInput - a.lastAgentInput);
  const from = new Set([pageKey(d.referrer), pageKey(d.url)].filter(Boolean));
  for (const s of recent) {
    const tabs = await Promise.all([...s.agentTabs].map((id) => chrome.tabs.get(id).catch(() => null)));
    if (tabs.some((t) => t && from.has(pageKey(t.url)))) return s;
  }
  return undefined;
}
const downloadInfo = (d: chrome.downloads.DownloadItem) => ({
  id: String(d.id),
  url: d.finalUrl || d.url,
  path: d.filename || undefined,
  bytes: d.fileSize >= 0 ? d.fileSize : undefined,
  state: d.state === 'in_progress' ? 'in progress' : d.state,
  error: d.error,
});
chrome.downloads.onCreated.addListener((d) => {
  void downloadSession(d).then((s) => {
    if (!s) return;
    downloadOwner.set(d.id, s);
    // it may have finished while we looked: send its current state
    void chrome.downloads.search({ id: d.id }).then(([now]) => s.send({ method: 'Bbm.download', params: downloadInfo(now || d) }));
  });
});
chrome.downloads.onChanged.addListener((delta) => {
  const s = downloadOwner.get(delta.id);
  if (!s || !(delta.state || delta.filename)) return;
  if (delta.state && delta.state.current !== 'in_progress') downloadOwner.delete(delta.id);
  void chrome.downloads.search({ id: delta.id }).then(([d]) => d && s.send({ method: 'Bbm.download', params: downloadInfo(d) }));
});
chrome.tabs.onUpdated.addListener((tabId, info, tab) => {
  if (info.groupId !== undefined) groupChanged(tab);
  if (info.url && tabId === activeTabId) void refreshMenu(); // a chrome:// page has no menu item
  const s = owner.get(tabId);
  // the user took an attached tab to one of our pages: let go of it (its next attach is refused)
  if (s?.attached.has(tabId) && info.url && isExtensionUrl(info.url)) {
    s.attached.delete(tabId);
    void chrome.debugger.detach({ tabId }).catch(() => {});
  }
  if (s?.discover) s.send({ method: 'Target.targetInfoChanged', params: { targetInfo: s.targetInfo(tab) } });
});

// A user tab dragged into an agent's group is shared with that agent; a shared tab dragged out is taken back.
// The agent's own tabs stay its own (Chrome also ungroups a tab moved to another window).
const sessionOfGroup = (groupId: number) => sessions.find((x) => x.live && [...x.groupByWindow.values()].includes(groupId));
const selfGrouping = new Set<number>(); // tabs addToGroup is grouping right now
function groupChanged(tab: chrome.tabs.Tab) {
  if (selfGrouping.has(tab.id!)) return;
  const s = owner.get(tab.id!);
  if (s) {
    if (!s.shared.has(tab.id!) || tab.groupId === s.groupByWindow.get(tab.windowId)) return;
    s.unshare(tab.id!); // dragged out; into another agent's group, it is shared with that agent below
  }
  // Chrome puts a tab a page opened into its opener's group: that is the page acting, not the user sharing
  // (pages' tabs go through the popup rules instead).
  if (tab.openerTabId != null && owner.has(tab.openerTabId)) return;
  sessionOfGroup(tab.groupId)?.share(tab);
}

// The toolbar button: share the tab with the agent working in this window (or the only one), or take it back.
async function toolbarClick(tab: chrome.tabs.Tab) {
  const s = owner.get(tab.id!);
  if (s) {
    if (!s.shared.has(tab.id!)) return; // the agent's own tab
    s.unshare(tab.id!);
    await chrome.tabs.ungroup(tab.id!).catch(() => {});
    return;
  }
  const live = sessions.filter((x) => x.live);
  const target = live.find((x) => x.groupByWindow.has(tab.windowId)) ?? (live.length === 1 ? live[0] : undefined);
  if (!target) {
    await chrome.action.setTitle({
      tabId: tab.id!,
      title: live.length ? 'bopbop: drag this tab into the agent group to share it' : 'bopbop: no agent connected',
    });
    return;
  }
  target.share(tab);
  await target.addToGroup(tab.id!);
}
chrome.action.onClicked.addListener((tab) => void toolbarClick(tab));

// Right-click on a page: "Share this tab with Agent:CW2" (one per connected agent), or "Stop sharing this tab".
type MenuItem = { id: string; title: string; visible: boolean };
let menuItems: MenuItem[] = [];
let menuBuilt = false; // false after a worker restart: Chrome still has the old worker's items
let menuQueue: Promise<unknown> = Promise.resolve();
let activeTabId: number | undefined; // the tab the user looks at (right-click happens there)
function refreshMenu() {
  menuQueue = menuQueue.then(buildMenu, buildMenu);
  return menuQueue;
}
// "Agent:KIM · xmas-show · idle 2 d": which agent this is, and whether it still works.
function menuName(s: Session) {
  // Chrome puts the selected text in place of %s, and reads & as a shortcut key
  const project = s.project.replaceAll('%', '').replaceAll('&', '&&');
  return [s.title, project, idleText(s.lastUsed)].filter(Boolean).join(' · ');
}
function idleText(since: number) {
  if (!since) return 'not used yet';
  const min = Math.floor((Date.now() - since) / 60_000);
  if (min < 10) return '';
  if (min < 60) return `idle ${min} min`;
  return min < 48 * 60 ? `idle ${Math.floor(min / 60)} h` : `idle ${Math.floor(min / 1440)} d`;
}
// Last use by server instance, kept in storage.session for the next service worker (written at most once a minute per agent).
let lastUsed: Record<string, number> = {};
let menuTimer: ReturnType<typeof setTimeout> | undefined;
function noteUse(s: Session) {
  // another agent was first in the menu: soon this one is (at most one rebuild a second)
  if (sessions.some((x) => x !== s && x.live && x.lastUsed > s.lastUsed))
    menuTimer ??= setTimeout(() => {
      menuTimer = undefined;
      void refreshMenu();
    }, 1000);
  s.lastUsed = Date.now();
  if (s.lastUsed - (lastUsed[s.instance] ?? 0) < 60_000) return;
  lastUsed[s.instance] = s.lastUsed;
  for (const [k, t] of Object.entries(lastUsed)) if (s.lastUsed - t > 7 * DAY) delete lastUsed[k];
  void chrome.storage.session.set({ lastUsed }).catch(() => {});
  void refreshMenu();
}
async function buildMenu() {
  const active =
    (activeTabId != null && (await chrome.tabs.get(activeTabId).catch(() => null))) ||
    (await chrome.tabs.query({ active: true, lastFocusedWindow: true }).catch(() => []))[0];
  const s = active?.id != null ? owner.get(active.id) : undefined;
  const free = active?.id != null && !s && /^https?:/.test(active.url || '');
  const next: MenuItem[] = sessions
    .filter((x) => x.live)
    .sort((a, b) => b.lastUsed - a.lastUsed || a.slot - b.slot)
    .map((x) => ({ id: `share:${x.slot}`, title: `Share this tab with ${menuName(x)}`, visible: free }));
  next.push({ id: 'unshare', title: 'Stop sharing this tab with the agent', visible: !!(s && active?.id != null && s.shared.has(active.id)) });
  if (menuBuilt && JSON.stringify(next) === JSON.stringify(menuItems)) return; // do not rebuild a menu the user may have open
  menuBuilt = true;
  menuItems = next;
  await chrome.contextMenus.removeAll();
  // only the items that apply: with one item Chrome shows it in the page menu itself, not in a "bopbop relay" submenu
  for (const i of next.filter((x) => x.visible))
    chrome.contextMenus.create({ id: i.id, title: i.title, contexts: ['all'] }, () => void chrome.runtime.lastError);
}
async function menuClick(id: string, tab?: chrome.tabs.Tab) {
  if (tab?.id == null) return;
  if (id === 'unshare') {
    const s = owner.get(tab.id);
    if (s?.shared.has(tab.id)) {
      s.unshare(tab.id);
      await chrome.tabs.ungroup(tab.id).catch(() => {});
    }
  } else if (id.startsWith('share:')) {
    const s = sessions[+id.slice(6)];
    if (s?.live && !owner.has(tab.id)) {
      s.share(tab);
      await s.addToGroup(tab.id);
    }
  }
  await refreshMenu();
}
chrome.contextMenus.onClicked.addListener((info, tab) => void menuClick(String(info.menuItemId), tab));
chrome.tabs.onActivated.addListener(({ tabId }) => {
  activeTabId = tabId;
  void refreshMenu();
});
// Moving to another window activates no tab: take that window's active tab.
async function windowFocused(windowId: number) {
  if (windowId !== chrome.windows.WINDOW_ID_NONE) {
    const [tab] = await chrome.tabs.query({ active: true, windowId }).catch(() => []);
    if (tab?.id != null) activeTabId = tab.id;
  }
  await refreshMenu();
}
chrome.windows.onFocusChanged.addListener((windowId) => void windowFocused(windowId));

// ---- the agents' tab requests. They wait in the toolbar popup (the badge counts them) until the user answers, the agent
// asks again or leaves, or 10 minutes pass. Kept in storage.session: a service-worker restart does not lose them.
type TabRequest = {
  id: string;
  slot: number;
  instance: string; // the server that asked: another one on the same slot does not get the tab
  agent: string; // the session's title
  color: GroupColor;
  project: string;
  match: string;
  reason: string;
  at: number;
  tabId?: number; // the tab and origin the notification named
  origin?: string;
  message: string;
};
const requestTitle = (agent: string) => `bopbop: ${agent} asks for a tab`;
const REQUEST_TTL = 10 * 60_000;
const requests = new Map<string, TabRequest>();
let requestsLoaded = loadRequests();
async function loadRequests() {
  const st = await chrome.storage.session
    .get<{ tabRequests?: TabRequest[]; lastUsed?: Record<string, number> }>(['tabRequests', 'lastUsed'])
    .catch(() => ({ tabRequests: undefined, lastUsed: undefined }));
  for (const r of st.tabRequests ?? []) requests.set(r.id, r);
  lastUsed = { ...st.lastUsed, ...lastUsed };
  expireRequests();
  paintRequests();
}
function requestsChanged() {
  void chrome.storage.session.set({ tabRequests: [...requests.values()] }).catch(() => {});
  paintRequests();
}
function dropRequests(gone: (r: TabRequest) => boolean) {
  const ids = [...requests.values()].filter(gone).map((r) => r.id);
  if (!ids.length) return;
  for (const id of ids) {
    requests.delete(id);
    void chrome.notifications.clear(id);
  }
  requestsChanged();
}
function expireRequests(now = Date.now()) {
  dropRequests((r) => now - r.at > REQUEST_TTL);
}

// The toolbar icon: the number of waiting requests (a click opens the popup), else "AI" on a tab the user shared.
function paintRequests() {
  const n = requests.size;
  void chrome.action.setBadgeBackgroundColor({ color: n ? '#b3261e' : '#1a5fb4' });
  void chrome.action.setBadgeText({ text: n ? String(n) : '' });
  void chrome.action.setPopup({ popup: n ? 'popup.html' : '' });
  void chrome.action.setTitle({ title: n ? `bopbop: ${n === 1 ? 'an agent asks' : `${n} agents ask`} for a tab` : 'bopbop' });
  for (const s of sessions) for (const id of s.shared) paintTab(id, s);
}
function paintTab(tabId: number, sharedWith?: Session) {
  // null: this tab shows the count of requests, like every other tab
  void chrome.action.setBadgeText({ tabId, text: sharedWith && !requests.size ? 'AI' : null! }).catch(() => {});
  void chrome.action
    .setTitle({
      tabId,
      title: sharedWith
        ? `bopbop: this tab is shared with ${sharedWith.title}. ${requests.size ? 'Right-click the page' : 'Click'} to stop sharing.`
        : 'bopbop',
    })
    .catch(() => {});
}

function tabMatches(url: string | undefined, match: string) {
  if (!url || !/^https?:/.test(url)) return false;
  const host = new URL(url).hostname;
  return host === match || host.endsWith('.' + match) || url.toLowerCase().includes(match);
}
// A tab on its way to another site: its URL is still the old one until the new page answers.
const leaving = (t: chrome.tabs.Tab) => !!t.pendingUrl && new URL(t.pendingUrl).origin !== new URL(t.url!).origin;
// The user's tab that fits a request: the one they used last.
async function matchingTab(match: string): Promise<chrome.tabs.Tab | undefined> {
  const tabs = (await chrome.tabs.query({})).filter((t) => t.id != null && !owner.has(t.id) && tabMatches(t.url, match) && !leaving(t));
  return tabs.sort((a, b) => (b.lastAccessed ?? 0) - (a.lastAccessed ?? 0))[0];
}
const requester = (r: TabRequest) => {
  const s = sessions[r.slot];
  return s?.live && s.instance === r.instance ? s : undefined;
};
// The user agreed to share the tab and site they were shown: not where the tab went since.
async function shareRequested(r: TabRequest, tabId?: number, origin?: string) {
  const tab = tabId != null && (await chrome.tabs.get(tabId).catch(() => null));
  // checked after the wait: the request may have ended or the agent left meanwhile
  const s = requester(r);
  if (!s || requests.get(r.id) !== r || Date.now() - r.at > REQUEST_TTL) return false;
  if (!tab || owner.has(tabId) || !tabMatches(tab.url, r.match) || new URL(tab.url!).origin !== origin) return false;
  if (leaving(tab)) return false;
  s.share(tab);
  await s.addToGroup(tabId);
  return true;
}
async function requestButton(id: string, index: number) {
  await requestsLoaded;
  expireRequests();
  const r = requests.get(id);
  if (!r) return;
  if (index === 0) {
    // the click may have started this worker: give the server a moment to connect again
    for (const t0 = Date.now(); !requester(r) && requests.has(id) && Date.now() - t0 < 10_000;) await new Promise((res) => setTimeout(res, 100));
    if (!(await shareRequested(r, r.tabId, r.origin)) && requests.has(id)) await notificationClick(id); // the popup says why
  } else dropRequests((x) => x.id === id);
}
chrome.notifications.onButtonClicked.addListener((id, index) => void requestButton(id, index));
chrome.notifications.onClicked.addListener((id) => void notificationClick(id));
async function notificationClick(id: string) {
  await requestsLoaded;
  const r = requests.get(id);
  if (!r) return;
  try {
    const { id: windowId } = await chrome.windows.getLastFocused({ windowTypes: ['normal'] });
    await chrome.windows.update(windowId!, { focused: true });
    await chrome.action.openPopup({ windowId }); // Chrome 127+
  } catch {
    if (r.tabId != null) await chrome.tabs.update(r.tabId, { active: true }).catch(() => {});
  }
}

// The popup asks for the list and sends the user's answers. Nothing else may: not a content script, not another page of
// ours, not popup.html opened in a tab (the real popup has no sender.tab).
export type PopupRequest = Pick<TabRequest, 'id' | 'agent' | 'project' | 'match' | 'reason'> & {
  connected: boolean;
  tab?: { id: number; title: string; host: string; origin: string };
};
async function popupRequests(): Promise<PopupRequest[]> {
  expireRequests();
  return Promise.all(
    [...requests.values()].map(async (r) => {
      const tab = await matchingTab(r.match);
      const { id, agent, project, match, reason } = r;
      const url = tab && new URL(tab.url!);
      return {
        id,
        agent,
        project,
        match,
        reason,
        connected: !!requester(r),
        tab: url && { id: tab.id!, title: clean(tab.title || '', 80), host: url.host, origin: url.origin },
      };
    }),
  );
}
async function popupMessage(m: { type?: string; id?: string; share?: boolean; tabId?: number; origin?: string }) {
  await requestsLoaded;
  const r = m.type === 'answer' ? requests.get(String(m.id)) : undefined;
  if (r && m.share) await shareRequested(r, m.tabId, m.origin);
  else if (r) dropRequests((x) => x.id === r.id);
  return popupRequests();
}
chrome.runtime.onMessage.addListener((m, sender, reply) => {
  if (sender.tab || sender.id !== chrome.runtime.id || sender.url !== chrome.runtime.getURL('popup.html')) return false;
  void popupMessage(m).then(reply);
  return true; // the reply comes later
});

// tests drive the menu and the notifications, which have no API to click them
Object.assign(globalThis, {
  bbmMenu: { items: () => menuItems, click: menuClick, focus: windowFocused, refresh: refreshMenu }, // focus: headless Chrome fires no onFocusChanged
  bbmRequests: () => [...requests.values()].map((r) => ({ id: r.id, agent: r.agent, tabId: r.tabId ?? null, message: r.message })),
  bbmExpireRequests: expireRequests,
  bbmAgeRequests: (ms: number) => {
    for (const r of requests.values()) r.at -= ms;
  },
  bbmReloadRequests: () => {
    requests.clear();
    return (requestsLoaded = loadRequests());
  },
  bbmLastUsed: (times: number[]) => {
    times.forEach((t, i) => (sessions[i].lastUsed = lastUsed[sessions[i].instance] = t));
    return refreshMenu();
  },
  bbmNotificationButton: requestButton,
});
(globalThis as { bbmToolbarClick?: typeof toolbarClick }).bbmToolbarClick = toolbarClick; // tests
chrome.tabs.onActivated.addListener(({ tabId }) => {
  const s = owner.get(tabId);
  if (!s) return;
  if (Date.now() - (selfActivated.get(tabId) || 0) < 1500) return; // an agent's own activation
  s.touched.add(tabId);
});
chrome.tabs.onRemoved.addListener((tabId) => {
  selfActivated.delete(tabId);
  windowOpened.delete(tabId);
  const s = owner.get(tabId);
  if (!s) return;
  owner.delete(tabId);
  s.touched.delete(tabId);
  if (s.shared.delete(tabId)) void saveShared();
  s.agentTabs.delete(tabId);
  s.attached.delete(tabId);
  if (s.discover) s.send({ method: 'Target.targetDestroyed', params: { targetId: String(tabId) } });
});

// ---- zero-paste pairing: the native host the MCP server installs gives the token to this extension only
// (its manifest's allowed_origins). At most one ask per backoff.nativeAsk: each ask starts a process.
const NATIVE_HOST = 'dev.bopbop.host';
let lastNativeAsk = 0;
async function tokenFromNativeHost(current: string) {
  if (Date.now() - lastNativeAsk < backoff.nativeAsk) return;
  // Only a token the host gave can be replaced. A pasted one (options page, or saved before native pairing
  // existed: no tokenSource) is the user's.
  const { tokenSource } = await chrome.storage.local.get<{ tokenSource?: string }>('tokenSource');
  if (current && tokenSource !== 'native') return;
  lastNativeAsk = Date.now();
  try {
    const reply = await chrome.runtime.sendNativeMessage(NATIVE_HOST, { type: 'pair' });
    const token = typeof reply?.token === 'string' ? reply.token : '';
    // The user may have saved a token while we waited: then theirs stays.
    const { token: now = '' } = await chrome.storage.local.get<{ token?: string }>('token');
    if (token.length >= 16 && token !== current && now === current) await chrome.storage.local.set({ token, tokenSource: 'native' });
  } catch {
    /* no host installed (the MCP server never ran here) or a browser without native messaging: paste the token */
  }
}

let sweepCursor = SLOTS; // next slot of the running sweep (SLOTS = no sweep running)
async function connectAll() {
  const { port = DEFAULT_PORT, token = '' } = await chrome.storage.local.get<{ port?: number; token?: string }>(['port', 'token']);
  if (!token) {
    void tokenFromNativeHost(''); // not paired: ask the native host, never connect without a token
    return;
  }
  // storage.session outlives a service-worker restart, so a worker that Chrome restarts every 30 s does not sweep each time.
  // A sweep tries one slot outside the window per tick, never all at once: Chrome queues connects to one host,
  // and a burst of refused ones would delay the pairing of a real server.
  const { lastSweep = 0 } = await chrome.storage.session.get<{ lastSweep?: number }>('lastSweep');
  if (Date.now() - lastSweep >= backoff.sweep) {
    sweepCursor = 0;
    await chrome.storage.session.set({ lastSweep: Date.now() });
  }
  const lastInWindow = sessions.reduce((m, s) => (s.ready ? Math.max(m, s.slot) : m), -1) + 2;
  await requestsLoaded;
  const asked = new Set([...requests.values()].map((r) => r.slot)); // after a worker restart: the user may answer now
  for (const s of sessions) if (s.slot <= lastInWindow || asked.has(s.slot)) void s.connect(+port, token);
  if (sweepCursor <= lastInWindow) sweepCursor = lastInWindow + 1; // the window is tried anyway
  if (sweepCursor < SLOTS) void sessions[sweepCursor++].connect(+port, token);
}

// ---- shared tabs survive a service-worker restart only in storage.session. The new worker has no session that
// owns them, so it gives them back (ungroups them): left in an orphan agent group, cleanup would close them.
async function saveShared() {
  await chrome.storage.session.set({ sharedTabs: sessions.flatMap((s) => [...s.shared]) }).catch(() => {});
}
async function recoverShared() {
  const { sharedTabs = [] } = await chrome.storage.session.get<{ sharedTabs?: number[] }>('sharedTabs').catch(() => ({ sharedTabs: [] }));
  const mine = new Set(sessions.flatMap((s) => [...s.shared]));
  for (const id of sharedTabs) {
    if (mine.has(id)) continue;
    paintTab(id);
    await chrome.tabs.ungroup(id).catch(() => {});
  }
  await saveShared();
}
void recoverShared();

// ---- cleanup: agent groups no live session owns (left by a Chrome or service worker restart, or BBM_KEEP_TABS)
// are closed once no tab in them was used for cleanupDays (options page; default 7, 0 = off). Closing a group's
// last tab removes the group. Only groups with an agent title are candidates, and only purple ones or ones an
// agent colored (title + color remembered in storage, one key per pair so sessions never overwrite each other):
// never the user's groups.
const AGENT_TITLE = /^Agent( \d+)?(:\S{1,40})?$/u; // Agent, Agent 2, Agent:CT2, Agent:🧪
const DAY = 864e5;
const coloredKey = (title: string | undefined, color: string) => `colored:${title}|${color}`;

async function rememberColored(title: string, color: GroupColor) {
  if (color !== 'purple') await chrome.storage.local.set({ [coloredKey(title, color)]: 1 });
}

async function bbmCleanup({ now = Date.now() } = {}) {
  const { cleanupDays = 7 } = await chrome.storage.local.get<{ cleanupDays?: number }>('cleanupDays');
  if (!(cleanupDays > 0)) return 0;
  const live = new Set(sessions.flatMap((s) => [...s.groupByWindow.values()]));
  const colored = new Set(Object.keys(await chrome.storage.local.get(null)).filter((k) => k.startsWith('colored:')));
  const stale: number[] = [];
  for (const g of await chrome.tabGroups.query({})) {
    if (live.has(g.id) || !AGENT_TITLE.test(g.title || '') || (g.color !== 'purple' && !colored.has(coloredKey(g.title, g.color)))) continue;
    const tabs = await chrome.tabs.query({ groupId: g.id });
    // lastAccessed is missing on very old Chrome: keep the group then.
    if (tabs.every((t) => t.lastAccessed && now - t.lastAccessed > cleanupDays * DAY)) stale.push(...tabs.map((t) => t.id!));
  }
  if (stale.length) await chrome.tabs.remove(stale).catch(() => {});
  // Forget the pairs no group has any more (closed here or by the user); keep those another group still uses.
  const left = new Set((await chrome.tabGroups.query({})).map((g) => coloredKey(g.title, g.color)));
  const gone = [...colored].filter((k) => !left.has(k));
  if (gone.length) await chrome.storage.local.remove(gone);
  return stale.length;
}
// Test hooks: bbmCleanup with a future `now`; bbmRemember = rememberColored; bbmBackoff to shorten the waits; bbmAttempts = connect times per slot.
// bbmDisconnect drops every server link, as an extension reload or a Chrome restart would; bbmSweep starts/stops a sweep.
Object.assign(globalThis, {
  bbmCleanup,
  bbmRemember: rememberColored,
  bbmBackoff: backoff,
  bbmAttempts: () => sessions.map((s) => s.attemptTimes),
  bbmDisconnect: () => {
    for (const s of sessions) s.ws?.close();
  },
  // bbmForget: lose what a service-worker restart loses (our groups), keep the tabs.
  bbmForget: () => {
    for (const x of sessions) x.groupByWindow.clear();
  },
  // bbmRestart: lose the shared tabs as a worker restart does (storage.session stays), then recover.
  bbmRestart: async () => {
    for (const x of sessions)
      for (const id of x.shared) {
        owner.delete(id);
        x.agentTabs.delete(id);
        if (x.attached.delete(id)) void chrome.debugger.detach({ tabId: id }).catch(() => {});
        if (x.discover) x.send({ method: 'Target.targetDestroyed', params: { targetId: String(id) } }); // the server forgets it too, as on a lost link
      }
    for (const x of sessions) x.shared.clear();
    await recoverShared();
  },
  bbmSweep: (start: boolean) => {
    sweepCursor = start ? 0 : SLOTS;
  },
});
void chrome.alarms.create('bbm-cleanup', { periodInMinutes: 60 });

// Reconnect loop. Active WebSocket traffic keeps the MV3 service worker alive (Chrome 116+).
void chrome.alarms.create('bbm-reconnect', { periodInMinutes: 0.5 });
chrome.alarms.onAlarm.addListener((a) => {
  if (a.name === 'bbm-cleanup') {
    void bbmCleanup();
    return;
  }
  void connectAll();
  void requestsLoaded.then(() => expireRequests());
  void refreshMenu(); // idle times
});
// Pair at once when the token or port is saved (options page).
chrome.storage.onChanged.addListener((changes) => {
  if (!changes.token && !changes.port) return;
  for (const s of sessions) {
    s.ws?.close();
    s.ws = null;
    s.resetBackoff();
  }
  void connectAll();
});
setInterval(() => {
  void connectAll();
  for (const s of sessions) s.send({ method: 'Relay.ping', params: {} });
}, 1000);
void connectAll();
