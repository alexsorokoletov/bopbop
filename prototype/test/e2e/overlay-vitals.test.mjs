// Agent overlay and the page's Web Vitals: no layout shift, LCP not delayed, no measurable INP change at 1× CPU
// and at most one frame at 6× CPU. The test app has its own costs (40 ms per click, 12 ms per key, a list
// that grows and shifts); the same actions run with the overlay off and on in adjacent pairs, and the median
// of the per-pair differences compares (one run's INP is the worst of its interactions, in 8 ms steps: noise).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { launchChromium } from '../../src/cdp/browser.ts';
import { Controller } from '../../src/controller.ts';
import { Overlay } from '../../src/overlay.ts';
import { startPages, hostInfo, overlayInfo } from '../helpers/overlay.mjs';

const APP = `<!doctype html><html><head><title>vitals app</title><style>
body { margin: 0; font: 16px system-ui, sans-serif; } header { padding: 16px; background: #eef; }
#hero { font-size: 44px; font-weight: 700; padding: 40px 16px; } .row { padding: 6px 16px; border-bottom: 1px solid #ddd; }
#bar { position: absolute; top: 420px; left: 16px; display: flex; gap: 8px; } button { padding: 8px 14px; } input { margin: 16px; width: 300px; }
</style></head><body>
<header>Vitals test app</header><div id="hero">The largest text on this page is the LCP element</div>
<div id="list"></div>
<div id="bar"><button id="b1">One</button><button id="b2">Two</button><button id="b3">Three</button><button id="b4">Four</button></div>
<input id="q" style="position:absolute;top:480px" placeholder="search">
<script>
  const busy = (ms) => { const t = performance.now(); while (performance.now() - t < ms); };
  let n = 0;
  for (const b of document.querySelectorAll('#bar button')) b.addEventListener('click', () => {
    busy(40);
    const r = document.createElement('div'); r.className = 'row'; r.textContent = 'row ' + ++n;
    document.getElementById('list').prepend(r);
  });
  document.getElementById('q').addEventListener('keydown', () => busy(12));
  // a late banner shifts the page with no input: the app's own CLS, the same with and without the overlay
  addEventListener('load', () => setTimeout(() => { const b = document.createElement('div'); b.className = 'row'; b.textContent = 'Cookie notice'; document.body.prepend(b); }, 100));
  const V = { inp: 0, events: 0, cls: 0, shifts: 0, lcp: 0, worst: null, lat: {} };
  new PerformanceObserver((l) => { for (const e of l.getEntries()) if (e.interactionId) {
    V.events++;
    V.lat[e.interactionId] = Math.max(V.lat[e.interactionId] || 0, e.duration);
    // the worst interaction, split: input delay / processing / presentation delay
    if (e.duration > V.inp) V.worst = [e.name, Math.round(e.processingStart - e.startTime), Math.round(e.processingEnd - e.processingStart), Math.round(e.startTime + e.duration - e.processingEnd)];
    V.inp = Math.max(V.inp, e.duration);
  } })
    .observe({ type: 'event', buffered: true, durationThreshold: 16 });
  new PerformanceObserver((l) => { for (const e of l.getEntries()) if (!e.hadRecentInput) { V.cls += e.value; V.shifts++; } })
    .observe({ type: 'layout-shift', buffered: true });
  new PerformanceObserver((l) => { for (const e of l.getEntries()) V.lcp = e.startTime; }).observe({ type: 'largest-contentful-paint', buffered: true });
  window.__vitals = () => V;
</script></body></html>`;

// The machine's own rendering (a GPU here; CI runners have none), and forced software GL like CI.
const SOFTWARE_GL = ['--disable-gpu', '--use-angle=swiftshader', '--enable-unsafe-swiftshader'];
let pages;
const ctx = {};
async function session(args) {
  const browser = await launchChromium({ args });
  const ov = new Overlay('full');
  const c = new Controller(browser, { overlay: ov });
  await c.init();
  return { browser, ov, c };
}
before(async () => {
  pages = await startPages({ '/app': APP });
  ctx.gpu = await session([]);
  ctx.sw = await session(SOFTWARE_GL);
});
after(async () => {
  for (const s of Object.values(ctx)) {
    s.ov.stop();
    await s.browser.close();
  }
  await pages?.close();
});

const STEPS = [
  { click: 'css=#b1' },
  { click: 'css=#b2' },
  { click: 'css=#b3' },
  { click: 'css=#b4' },
  { type: 'css=#q', text: 'hello' },
  { click: 'css=#b1' },
  { click: 'css=#b2' },
  { click: 'css=#b3' },
  { click: 'css=#b4' },
  { type: 'css=#q', text: 'world' },
];

let run = 0;
async function measure({ c, ov }, on, cpu) {
  ov.stop();
  ov.mode = on ? 'full' : 'off';
  await c.navigate(`${pages.base}/app?run=${++run}`, undefined, { snapshot: 'none' });
  const tab = await c.tab();
  if (on) await ov.show(tab, { state: 'thinking' }); // what the server shows after the navigate call
  await new Promise((r) => setTimeout(r, 250)); // the banner
  const lcp = JSON.parse(await c.evaluate({ expression: 'JSON.stringify(__vitals())', diff: false })).lcp;
  await tab.root.send('Emulation.setCPUThrottlingRate', { rate: cpu });
  try {
    ov.callStart();
    const r = await c.act(STEPS, { snapshot: 'none' });
    assert.doesNotMatch(r.text, /✗/, r.text);
    ov.callEnd(tab);
  } finally {
    await tab.root.send('Emulation.setCPUThrottlingRate', { rate: 1 });
  }
  if (on) assert.ok(await hostInfo(tab.root), 'overlay was on');
  else assert.equal(await hostInfo(tab.root), null, 'overlay was off');
  await new Promise((r) => setTimeout(r, 300)); // the last interaction's entry
  const v = JSON.parse(await c.evaluate({ expression: 'JSON.stringify(__vitals())', diff: false }));
  const lat = Object.values(v.lat);
  return { ...v, lcp, mean: lat.reduce((a, b) => a + b, 0) / lat.length };
}
const median = (xs) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)];

test('software GL (no GPU, as on CI runners): the glow is the static CSS one, not WebGL', async () => {
  const { c, ov } = ctx.sw;
  ov.mode = 'full';
  await c.navigate(`${pages.base}/app?run=${++run}`, undefined, { snapshot: 'none' });
  const tab = await c.tab();
  await ov.show(tab, { state: 'thinking' });
  await new Promise((r) => setTimeout(r, 500)); // the Worker reports its renderer
  assert.equal((await overlayInfo(tab)).glow, 'css');
  await tab.ov({ t: 'off' });
});

for (const [gl, cpu] of [
  ['gpu', 1],
  ['gpu', 6],
  ['sw', 1],
]) {
  test(
    `web vitals with the overlay at ${cpu}× CPU (${gl === 'sw' ? 'software GL' : 'default GL'}): same CLS, LCP not delayed, INP within ${cpu === 1 ? 'measurement noise' : 'one frame'}`,
    { timeout: 240000 },
    async () => {
      // Pairs: the two runs of a pair are adjacent, so a change in the machine's load (on CI, other test files run
      // at the same time) changes both, and their difference cancels it; the median drops a pair that a load
      // spike or a GC hit. Every other pair runs the overlay first, so a cost of the second run cancels too.
      // 6x: 5 pairs, its INP varies most (CI off-only runs 48-88 ms); 1x: 3 pairs.
      const pairs = [];
      for (let i = 0; i < (cpu === 1 ? 3 : 5); i++) {
        const p = {};
        for (const mode of i % 2 ? ['on', 'off'] : ['off', 'on']) p[mode] = await measure(ctx[gl], mode === 'on', cpu);
        pairs.push(p);
      }
      const side = (m) => ({
        inp: median(pairs.map((p) => p[m].inp)),
        cls: median(pairs.map((p) => p[m].cls)),
        shifts: median(pairs.map((p) => p[m].shifts)),
        lcp: median(pairs.map((p) => p[m].lcp)),
        // mean latency of the interactions of a run: steadier than INP (the worst one, in 8 ms steps)
        mean: +median(pairs.map((p) => p[m].mean)).toFixed(1),
      });
      const off = side('off'),
        on = side('on');
      const d = (k) => median(pairs.map((p) => p.on[k] - p.off[k]));
      const dInp = d('inp'),
        dMean = +d('mean').toFixed(1);
      // every run: INP, mean, the worst interaction (event, input delay / processing / presentation delay ms)
      const runs = pairs.map((p) => ({ off: [p.off.inp, +p.off.mean.toFixed(1), p.off.worst], on: [p.on.inp, +p.on.mean.toFixed(1), p.on.worst] }));
      console.log(
        `vitals ${gl} ${cpu}x CPU: off ${JSON.stringify(off)} on ${JSON.stringify(on)} median on-off: inp ${dInp} mean ${dMean} pairs ${JSON.stringify(runs)}`,
      );
      assert.equal(on.shifts, off.shifts, 'the overlay adds no layout shift');
      assert.ok(Math.abs(on.cls - off.cls) < 0.001, `CLS ${off.cls} -> ${on.cls}`);
      assert.ok(on.lcp <= off.lcp * 1.2 + 16, `LCP ${off.lcp} -> ${on.lcp} ms`);
      // Event durations are rounded to 8 ms; a frame is 16.7 ms. 1x: no change beyond one 8 ms step (INP) and
      // 4 ms (mean); 6x: at most one frame.
      const [inpLimit, meanLimit] = cpu === 1 ? [8, 4] : [17, 17];
      assert.ok(dInp <= inpLimit, `INP +${dInp} ms at ${cpu}x, median of pairs (limit +${inpLimit} ms); off ${off.inp} on ${on.inp}`);
      assert.ok(dMean <= meanLimit, `mean interaction +${dMean} ms at ${cpu}x, median of pairs (limit +${meanLimit} ms); off ${off.mean} on ${on.mean}`);
    },
  );
}
