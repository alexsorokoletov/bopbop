// bopbop for Firefox: background event page.
// Connects to local bopbop MCP servers on ws://127.0.0.1:<BASE_PORT + slot> and runs their commands in the tabs the
// server opened (its "bopbop" tab group). Pairing is the same mutual HMAC challenge-response as the Chrome relay: the
// token never crosses the wire and no command runs before the server proved it knows the token.
// Firefox has no debugger API: input is synthetic (synth.js) and page code goes in with scripting.executeScript,
// only into the agent's own tabs. Nothing is sent anywhere but 127.0.0.1.
/* global browser */

const BASE_PORT = 9433; // the Chrome relay uses 9333..9362: a separate range, so the two extensions never meet
const SLOTS = 30;
const NATIVE_HOST = 'dev.bopbop.host';
const PAGE_SCRIPTS = ['agent.js', 'synth.js'];
const GROUP_COLORS = ['grey', 'blue', 'red', 'yellow', 'green', 'pink', 'purple', 'cyan', 'orange'];
const backoff = { min: 1000, max: 10000, nativeAsk: 10000 };

const hex = (buf) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
async function hmac(token, msg) {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(token), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return hex(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(msg)));
}

const owner = new Map(); // tabId -> Session

class Session {
  constructor(slot) {
    this.slot = slot;
    this.ws = null;
    this.ready = false;
    this.bidi = false;
    this.tabs = new Set();
    this.dialogAccept = new Map(); // tabId -> the agent's dialog answer, for the tab's next documents
    this.groupByWindow = new Map();
    this.label = '';
    this.color = 'purple';
    this.retryDelay = backoff.min;
    this.nextTry = 0;
  }

  get title() {
    if (this.label) return `bopbop:${this.label}`;
    return this.slot === 0 ? 'bopbop' : `bopbop ${this.slot + 1}`;
  }

  get live() {
    return this.ws?.readyState === 1 && this.ready;
  }

  send(msg) {
    if (this.live) this.ws.send(JSON.stringify(msg));
  }

  backOff() {
    this.nextTry = Date.now() + this.retryDelay;
    this.retryDelay = Math.min(this.retryDelay * 2, backoff.max);
  }

  async connect(token) {
    if (this.ws && this.ws.readyState <= 1) return;
    if (Date.now() < this.nextTry) return;
    let sock;
    try {
      sock = new WebSocket(`ws://127.0.0.1:${BASE_PORT + this.slot}/firefox`);
    } catch {
      return this.backOff();
    }
    this.ws = sock;
    this.ready = false;
    const nonce = hex(crypto.getRandomValues(new Uint8Array(16)));
    let stage = 'hello';
    sock.onopen = () => {
      const m = browser.runtime.getManifest();
      sock.send(JSON.stringify({ type: 'hello', nonce, build: `firefox ${m.version}` }));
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
        if (m.proof !== (await hmac(token, `server:${nonce}`))) {
          void tokenFromNativeHost(token); // the server's token may have changed
          return sock.close();
        }
        stage = 'auth';
        sock.send(JSON.stringify({ type: 'auth', proof: await hmac(token, `ext:${m.nonce}`) }));
      } else if (stage === 'auth' && m.type === 'ready') {
        this.ready = true;
        this.retryDelay = backoff.min;
        void updateBadge();
      } else sock.close();
    };
    sock.onclose = () => {
      if (this.ws !== sock) return;
      const was = this.ready;
      this.ws = null;
      this.ready = false;
      if (was) {
        this.nextTry = Date.now() + backoff.min;
        void this.end();
      } else this.backOff();
      void updateBadge();
    };
    sock.onerror = () => {};
  }

  async onMessage(raw) {
    let msg;
    try {
      msg = JSON.parse(raw);
    } catch {
      return;
    }
    const { id, method, params = {} } = msg;
    const fn = commands[method];
    // The reply goes only to the connection the command came from: after a reconnect the server's request ids start
    // again, so a late reply on the new connection would answer another request.
    const from = this.ws;
    const reply = (m) => {
      if (this.ws === from) this.send(m);
    };
    try {
      if (!fn) throw new Error(`unknown command ${method}`);
      if (params.tabId != null && !this.tabs.has(params.tabId)) throw new Error(`tab ${params.tabId} is not a tab of this session`);
      const result = await fn(this, params);
      reply({ id, result: result === undefined ? null : result });
    } catch (e) {
      reply({ id, error: String(e?.message || e) });
    }
  }

  adopt(tabId) {
    owner.set(tabId, this);
    this.tabs.add(tabId);
  }

  async addToGroup(tabId) {
    try {
      const { windowId } = await browser.tabs.get(tabId);
      const existing = this.groupByWindow.get(windowId);
      if (existing != null) {
        try {
          await browser.tabs.group({ groupId: existing, tabIds: [tabId] });
          return;
        } catch {
          this.groupByWindow.delete(windowId);
        }
      }
      const groupId = await browser.tabs.group({ tabIds: [tabId], createProperties: { windowId } });
      this.groupByWindow.set(windowId, groupId);
      await browser.tabGroups.update(groupId, { title: this.title, color: this.color });
    } catch {
      /* no tab groups here: ignore */
    }
  }

  // Session end (the server left): close the agent's tabs the user never looked at, ungroup the rest.
  async end() {
    this.bidi = false;
    const tabs = [...this.tabs];
    this.tabs.clear();
    for (const t of tabs) owner.delete(t);
    this.groupByWindow.clear();
    const keep = [];
    const close = [];
    for (const id of tabs) {
      const t = await browser.tabs.get(id).catch(() => null);
      if (!t) continue;
      (touched.has(id) ? keep : close).push(id);
      touched.delete(id);
    }
    // the user's tabs from here on: the page gets its own alert/confirm/prompt and window.open back
    for (const tabId of keep) await browser.scripting.executeScript({ target: { tabId, allFrames: true }, world: 'MAIN', func: unhookPage }).catch(() => {});
    if (keep.length) await browser.tabs.ungroup(keep).catch(() => {});
    if (close.length) await browser.tabs.remove(close).catch(() => {});
  }
}

// Runs in the page world before dialogs-main.js: its answer until the agent sets a policy in the document.
function setDialogDefault(accept) {
  window.__bbmDialogDefault = { accept };
}

// Runs in the page world: undoes dialogs-main.js and popup-main.js (newest first, so the natives come back last).
function unhookPage() {
  const hooks = globalThis.__bbmUnhooks || [];
  delete globalThis.__bbmUnhooks;
  for (const f of hooks.reverse())
    try {
      f();
    } catch {}
}

const sessions = Array.from({ length: SLOTS }, (_, i) => new Session(i));
const touched = new Set(); // agent tabs the user activated: kept at session end

// ---- page code: the page agent + synthetic input, injected on demand into one frame of an agent tab ----
async function exec(tabId, frameId, func, args, world) {
  const [r] = await browser.scripting.executeScript({ target: { tabId, frameIds: [frameId] }, func, args, ...(world ? { world } : {}) });
  if (!r) throw new Error('frame not found');
  if (r.error) throw new Error(String(r.error.message || r.error));
  return r.result;
}

async function ensurePage(tabId, frameId) {
  const has = await exec(tabId, frameId, () => !!(globalThis.__bbm && globalThis.__bbmSynth));
  if (!has) await browser.scripting.executeScript({ target: { tabId, frameIds: [frameId] }, files: PAGE_SCRIPTS });
}

const callInPage = async (ns, fn, args) => {
  try {
    if (!globalThis[ns]) return { missing: true };
    const v = await globalThis[ns][fn](...args);
    return { ok: v === undefined ? null : v };
  } catch (e) {
    return { err: String((e && e.message) || e) };
  }
};

async function call(tabId, frameId, ns, fn, args) {
  let r = await exec(tabId, frameId, callInPage, [ns, fn, args]);
  if (r?.missing) {
    await ensurePage(tabId, frameId);
    r = await exec(tabId, frameId, callInPage, [ns, fn, args]);
  }
  if (r?.missing) throw new Error(`${ns} missing`);
  if (r?.err) throw new Error(r.err);
  return r?.ok;
}

// Each new document of an agent tab gets, as early as we can: the dialog shim (alert/confirm/prompt answered by the
// agent's policy), the popup hook (a synthetic click cannot open a tab: the page asks us) and the short-timer counter
// for the quiet wait, in the page world; and the popup relay in the isolated world. The user's other tabs never get them.
browser.webNavigation.onCommitted.addListener((d) => {
  if (!owner.has(d.tabId)) return;
  // the server resets its frame state for the tab: a navigation the page started has no navigate command
  if (d.frameId === 0) owner.get(d.tabId).send({ event: 'navigated', tabId: d.tabId });
  const target = { tabId: d.tabId, frameIds: [d.frameId] };
  // Launched BiDi answers native prompts itself; attached BiDi (the user's profile) keeps the shim.
  // BiDi clicks are trusted and open real popups (tabs.onCreated reports them): the page keeps its own window.open.
  const s = owner.get(d.tabId);
  const shim = !s.bidi || s.dialogShim;
  // the shim's answer until the agent sets one in this document: the tab's last answer (accept, as the server, by
  // default); prompt text never carries over to another document
  if (shim)
    browser.scripting
      .executeScript({ target, world: 'MAIN', injectImmediately: true, func: setDialogDefault, args: [s.dialogAccept.get(d.tabId) ?? true] })
      .catch(() => {});
  const main = [...(shim ? ['dialogs-main.js'] : []), ...(s.bidi ? [] : ['popup-main.js']), 'timers-main.js'];
  browser.scripting.executeScript({ target, files: main, world: 'MAIN', injectImmediately: true }).catch(() => {});
  if (!s.bidi) browser.scripting.executeScript({ target, files: ['popup-iso.js'], injectImmediately: true }).catch(() => {});
});

// tab: a tab id, or a promise of one: the wait then starts before the tab exists, so a fast (cached) page cannot
// finish unseen. ignoreBlank: a new tab's first about:blank does not count as the page.
// A same-document navigation (another #fragment, back/forward between history entries of one page) has no load: its
// fragment or history event ends the wait, unless a new document started loading first (its router can change the
// URL before the load is complete).
function waitLoad(tab, timeout = 15000, { ignoreBlank = false } = {}) {
  return new Promise((res) => {
    let tabId = null;
    const seen = new Set();
    const loading = new Set();
    const nav = browser.webNavigation;
    const ends = [nav.onCompleted, nav.onErrorOccurred];
    const sameDoc = [nav.onReferenceFragmentUpdated, nav.onHistoryStateUpdated].filter(Boolean);
    const done = () => {
      for (const e of ends) e.removeListener(on);
      for (const e of sameDoc) e.removeListener(onSameDoc);
      nav.onBeforeNavigate?.removeListener(onStart);
      clearTimeout(t);
      res();
    };
    const on = (d) => {
      if (d.frameId !== 0 || (ignoreBlank && d.url === 'about:blank')) return;
      if (tabId === null) seen.add(d.tabId);
      else if (d.tabId === tabId) done();
    };
    const onStart = (d) => {
      if (d.frameId === 0) loading.add(d.tabId);
    };
    const onSameDoc = (d) => {
      if (d.frameId !== 0 || loading.has(d.tabId)) return;
      on(d);
    };
    const t = setTimeout(done, timeout);
    for (const e of ends) e.addListener(on);
    for (const e of sameDoc) e.addListener(onSameDoc);
    nav.onBeforeNavigate?.addListener(onStart);
    void Promise.resolve(tab).then((id) => {
      tabId = id;
      if (id < 0 || seen.has(id)) done();
    });
  });
}

const tabInfo = (t) => ({ tabId: t.id, url: t.url || 'about:blank', title: t.title || '', active: !!t.active, openerTabId: t.openerTabId ?? null });

const commands = {
  'input.backend': (s, { bidi, dialogShim }) => {
    s.bidi = !!bidi;
    s.dialogShim = !!dialogShim;
  },
  // Resolve in the extension realm: its ref table is not shared with a BiDi sandbox.
  async 'bidi.element'(s, { tabId, frameId = 0, ref, attribute, remove = false }) {
    await ensurePage(tabId, frameId);
    return exec(
      tabId,
      frameId,
      (ref, attribute, remove) => {
        const e = globalThis.__bbm.el(ref);
        if (remove) e.removeAttribute(attribute);
        else e.setAttribute(attribute, '');
      },
      [ref, attribute, remove],
    );
  },
  // The isolated world shares the DOM with BiDi's sandbox. Only agent-owned tabs pass onMessage's guard.
  mark: (s, { tabId, frameId = 0, nonce }) =>
    exec(
      tabId,
      frameId,
      (nonce) => {
        if (!document.documentElement) throw new Error('document not ready');
        document.documentElement.setAttribute('data-bopbop-bidi', nonce);
        // The page can copy the nonce into another document. The server also matches this document's origin and its
        // start time: the isolated world reads performance.timeOrigin through its wrapper, so page code cannot change it.
        return { url: location.href, timeOrigin: performance.timeOrigin };
      },
      [String(nonce)],
    ),
  unmark: (s, { tabId, frameId = 0, nonce }) =>
    exec(
      tabId,
      frameId,
      (nonce) => {
        const root = document.documentElement;
        if (root?.getAttribute('data-bopbop-bidi') === nonce) root.removeAttribute('data-bopbop-bidi');
      },
      [String(nonce)],
    ),
  async info() {
    const m = browser.runtime.getManifest();
    return { version: m.version, ua: navigator.userAgent };
  },
  async 'tabs.list'(s) {
    const out = [];
    for (const id of s.tabs) {
      const t = await browser.tabs.get(id).catch(() => null);
      if (t) out.push(tabInfo(t));
    }
    return out;
  },
  async 'tabs.create'(s, { url = 'about:blank', active = false }) {
    // a new agent tab goes into the session's group; it does not take the user's focus unless asked
    let created;
    const loaded = url === 'about:blank' ? null : waitLoad(new Promise((r) => (created = r)), 15000, { ignoreBlank: true });
    let t;
    try {
      t = await browser.tabs.create({ url, active });
    } finally {
      created?.(t ? t.id : -1);
    }
    s.adopt(t.id);
    await s.addToGroup(t.id);
    await loaded;
    return tabInfo(await browser.tabs.get(t.id));
  },
  async 'tabs.close'(s, { tabId }) {
    s.tabs.delete(tabId);
    owner.delete(tabId);
    await browser.tabs.remove(tabId);
  },
  async 'tabs.activate'(s, { tabId }) {
    const t = await browser.tabs.update(tabId, { active: true });
    await browser.windows.update(t.windowId, { focused: true }).catch(() => {});
  },
  async label(s, { label = '', color }) {
    s.label = String(label).slice(0, 40);
    if (GROUP_COLORS.includes(color)) s.color = color;
    for (const g of s.groupByWindow.values()) await browser.tabGroups.update(g, { title: s.title, color: s.color }).catch(() => {});
    return s.title;
  },
  async navigate(s, { tabId, url }) {
    const w = waitLoad(tabId);
    if (url === 'back') await browser.tabs.goBack(tabId);
    else if (url === 'forward') await browser.tabs.goForward(tabId);
    else if (url === 'reload') await browser.tabs.reload(tabId);
    else await browser.tabs.update(tabId, { url });
    await w;
    return tabInfo(await browser.tabs.get(tabId));
  },
  call: (s, { tabId, frameId = 0, ns = '__bbm', fn, args = [] }) => {
    if (ns !== '__bbm' && ns !== '__bbmSynth') throw new Error('bad namespace');
    if (ns === '__bbmSynth' && fn === 'setDialogPolicy' && frameId === 0) s.dialogAccept.set(tabId, !!args[0]?.accept);
    return call(tabId, frameId, ns, String(fn), args);
  },
  // the frameId of the iframe element `ref` in frame `frameId` (or -1)
  async childFrame(s, { tabId, frameId = 0, ref }) {
    await ensurePage(tabId, frameId);
    return exec(
      tabId,
      frameId,
      (ref) => {
        const e = globalThis.__bbm.el(ref);
        return e ? browser.runtime.getFrameId(e.contentWindow || e) : -1;
      },
      [String(ref)],
    );
  },
  viewport: (s, { tabId }) => exec(tabId, 0, () => ({ w: innerWidth, h: innerHeight, dpr: devicePixelRatio, sx: scrollX, sy: scrollY })),
  async screenshot(s, { tabId, format = 'jpeg', quality = 80, rect, scale }) {
    const data = await browser.tabs.captureTab(tabId, { format, quality, ...(rect ? { rect } : {}), ...(scale ? { scale } : {}) });
    return { data: data.replace(/^data:image\/\w+;base64,/, '') };
  },
  // one message to the agent overlay (top frame); install = add the overlay code to a document that has none
  async ov(s, { tabId, msg, install = false }) {
    const send = (m) =>
      exec(
        tabId,
        0,
        async (m) => {
          try {
            return { ok: globalThis.__bbmOv ? await globalThis.__bbmOv(m) : 'missing' };
          } catch (e) {
            return { err: String((e && e.message) || e) };
          }
        },
        [m],
      );
    let r = await send(msg);
    if (r?.ok === 'missing' && install) {
      await browser.scripting.executeScript({ target: { tabId, frameIds: [0] }, files: ['overlay.js'] });
      r = await send(msg);
    }
    if (r?.err) throw new Error(r.err);
    return r?.ok ?? null;
  },
};

// ---- tab events: a popup opened by an agent tab joins the session; closed tabs leave it ----
browser.tabs.onCreated.addListener((t) => {
  const s = t.openerTabId != null ? owner.get(t.openerTabId) : null;
  if (!s || !s.live) return;
  s.adopt(t.id);
  void s.addToGroup(t.id);
  s.send({ event: 'tabCreated', tab: tabInfo(t) });
});
browser.tabs.onRemoved.addListener((tabId) => {
  const s = owner.get(tabId);
  if (!s) return;
  owner.delete(tabId);
  s.tabs.delete(tabId);
  touched.delete(tabId);
  s.send({ event: 'tabRemoved', tabId });
});
browser.tabs.onActivated.addListener(({ tabId }) => {
  if (owner.has(tabId)) touched.add(tabId);
});

// ---- popups from synthetic clicks: the page asks (popup-main.js -> popup-iso.js), we open the tab ----
browser.runtime.onMessage.addListener((m, sender) => {
  const tabId = sender.tab?.id;
  if (!m || typeof m.bbmPopup !== 'string' || tabId == null || !owner.has(tabId)) return;
  if (!/^https?:/.test(m.bbmPopup)) return;
  void browser.tabs.create({ url: m.bbmPopup, openerTabId: tabId, active: false });
});

// ---- pairing token: native messaging host (zero paste) or the options page ----
let lastNativeAsk = 0;
async function tokenFromNativeHost(current) {
  if (Date.now() - lastNativeAsk < backoff.nativeAsk) return;
  const { tokenSource } = await browser.storage.local.get('tokenSource');
  if (current && tokenSource !== 'native') return; // a pasted token is the user's
  lastNativeAsk = Date.now();
  try {
    const reply = await browser.runtime.sendNativeMessage(NATIVE_HOST, { type: 'pair' });
    const token = typeof reply?.token === 'string' ? reply.token : '';
    const { token: now = '' } = await browser.storage.local.get('token');
    if (token.length >= 16 && token !== current && now === current) await browser.storage.local.set({ token, tokenSource: 'native' });
  } catch {
    /* no host installed (the server never ran here): paste the token on the options page */
  }
}

let sweep = 0;
async function connectAll() {
  const { token = '' } = await browser.storage.local.get('token');
  if (!token) {
    void tokenFromNativeHost('');
    return;
  }
  // servers take the first free port: try up to 2 slots past the highest live one, plus one more slot per tick
  const last = sessions.reduce((m, s) => (s.ready ? Math.max(m, s.slot) : m), -1) + 2;
  for (const s of sessions) if (s.slot <= last) void s.connect(token);
  sweep = sweep <= last || sweep >= SLOTS ? last + 1 : sweep;
  if (sweep < SLOTS) void sessions[sweep++].connect(token);
}

async function updateBadge() {
  const n = sessions.filter((s) => s.live).length;
  await browser.action.setBadgeText({ text: n ? String(n) : '' }).catch(() => {});
  await browser.action.setBadgeBackgroundColor({ color: '#2e7d32' }).catch(() => {});
  await browser.action.setTitle({ title: n ? `bopbop: ${n} agent session${n === 1 ? '' : 's'} connected` : 'bopbop: no agent connected' }).catch(() => {});
}

browser.storage.onChanged.addListener(async (ch) => {
  if (!ch.token) return;
  // the socket's onclose skips a replaced socket: end each session here, so its tabs never pass to the next pairing
  await Promise.all(
    sessions.map((s) => {
      const paired = s.ready || s.tabs.size > 0;
      s.ws?.close();
      s.ws = null;
      s.ready = false;
      s.nextTry = 0;
      return paired ? s.end() : Promise.resolve();
    }),
  );
  void updateBadge();
  void connectAll();
});
browser.action.onClicked.addListener(() => void browser.runtime.openOptionsPage());

// The event page stops after 30 s idle. While a server is paired, one extension API call every 20 s keeps it alive
// (WebSocket traffic alone does not). When nothing is paired the alarm wakes it to look for a server.
setInterval(() => void connectAll(), 1000);
setInterval(() => {
  if (sessions.some((s) => s.live)) void browser.runtime.getPlatformInfo();
}, 20000);
browser.alarms.create('bbm-reconnect', { periodInMinutes: 0.5 });
browser.alarms.onAlarm.addListener(() => void connectAll());
browser.runtime.onStartup.addListener(() => void connectAll());
void connectAll();
void updateBadge();
