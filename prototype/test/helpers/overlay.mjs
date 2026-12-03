// Agent overlay test helpers: small test pages and a look inside the overlay (it lives in a closed shadow root
// in bopbop's isolated world, so the page cannot see it; the test asks the overlay itself).
import http from 'node:http';

const PLAIN = `<!doctype html><html><head><title>plain</title></head><body style="margin:0;font:16px sans-serif">
<h1>Plain page</h1><p>Some text.</p>
<button id="save" style="position:absolute;left:300px;top:300px;width:120px;height:40px" onclick="document.getElementById('out').textContent='saved'">Save</button>
<form onsubmit="event.preventDefault()"><button id="noop" style="position:absolute;left:500px;top:300px">Does nothing</button></form>
<p id="out"></p></body></html>`;

// A page that does everything it can to the overlay: !important on everything, hides the host element,
// redefines the named fonts, zooms the root.
const HOSTILE = `<!doctype html><html style="zoom:1.5"><head><title>hostile</title><style>
@font-face { font-family: "Segoe UI"; src: local("Courier New"); }
@font-face { font-family: Roboto; src: local("Courier New"); }
@font-face { font-family: Menlo; src: local("Times New Roman"); }
* { letter-spacing: 9px !important; text-transform: uppercase !important; word-spacing: 20px !important; font-size: 30px !important;
    line-height: 3 !important; font-family: "Comic Sans MS", cursive !important; color: red !important; }
bopbop-overlay { display: none !important; opacity: 0 !important; zoom: 3 !important; }
[popover] { inset: 40px !important; }
body { font-size: 22px; }
</style></head><body><h1>Hostile page</h1>
<button id="save" style="position:absolute;left:200px;top:200px">Save</button></body></html>`;

// load is held back by an image that answers after 1.5 s
const SLOW = `<!doctype html><html><head><title>slow</title></head><body><h1>Slow page</h1><img src="/hang.png" width="10" height="10"></body></html>`;

export function startPages(extra = {}) {
  const pages = { '/plain': PLAIN, '/hostile': HOSTILE, '/slow': SLOW, ...extra };
  const server = http.createServer((req, res) => {
    const path = req.url.split('?')[0];
    if (path === '/hang.png') {
      setTimeout(() => res.writeHead(404).end(), 1500);
      return;
    }
    const body = pages[path];
    if (!body) {
      res.writeHead(404).end();
      return;
    }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(typeof body === 'function' ? body(req) : body);
  });
  return new Promise((resolve) =>
    server.listen(0, '127.0.0.1', () => resolve({ base: `http://127.0.0.1:${server.address().port}`, close: () => new Promise((r) => server.close(r)) })),
  );
}

/** What the overlay shows now (null: no overlay in this document). */
export async function overlayInfo(tab) {
  const f = tab.mainFrame;
  if (!f?.ctx) return null;
  const r = await f.session.send('Runtime.evaluate', {
    expression: `globalThis.__bbmOv ? globalThis.__bbmOv({ t: 'debug' }) : null`,
    contextId: f.ctx,
    returnByValue: true,
  });
  return r.result?.value ?? null;
}

/** The host element as the page sees it (main world). */
export async function hostInfo(session) {
  const r = await session.send('Runtime.evaluate', {
    expression: `(() => { const h = document.querySelector('bopbop-overlay'); if (!h) return null;
      const cs = getComputedStyle(h);
      return { shadowVisible: !!h.shadowRoot, popoverOpen: h.matches(':popover-open'), pointerEvents: cs.pointerEvents, display: cs.display, count: document.querySelectorAll('bopbop-overlay').length }; })()`,
    returnByValue: true,
  });
  return r.result?.value ?? null;
}

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Polls fn until it returns a truthy value or ms pass; returns the last value and the time it took. */
export async function until(fn, ms, every = 100) {
  const t0 = Date.now();
  let v;
  while (Date.now() - t0 < ms) {
    v = await fn();
    if (v) return { v, ms: Date.now() - t0 };
    await sleep(every);
  }
  return { v, ms: Date.now() - t0 };
}
