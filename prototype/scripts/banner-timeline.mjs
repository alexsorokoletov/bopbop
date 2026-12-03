// Measures how long Chrome shows the "started debugging this browser" banner during one scripted agent task.
// The banner is up while the extension has the debugger on any tab, and Chrome closes it 5 s after the last detach
// (ExtensionDevToolsInfoBarDelegate::kAutoCloseDelay). A worker poll of chrome.debugger.getTargets() gives the
// attached state every 100 ms.
//   node scripts/banner-timeline.mjs [out.json]      (BBM_IDLE_DETACH_MS=0 for the old behaviour)
// The task: open turboai.dev/blog, find and open a post, read it, with an agent's think time between the calls,
// then the session stays open (the user reads the answer) until it ends.
import { randomBytes } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { startRelay } from '../src/relay.ts';
import { Controller } from '../src/controller.ts';
import { runCall } from '../src/call.ts';
import { launchWithExtension } from '../test/helpers/extension.mjs';

const BANNER_LINGER = 5000;
const PORT = 9399;
const out = process.argv[2];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const token = randomBytes(16).toString('hex');
const relay = startRelay({ port: PORT, token, timeoutMs: 30000 });
const chromium = await launchWithExtension({ token, port: PORT });
const browser = await relay;
const c = new Controller(browser, { front: false });
await c.init();

const t0 = Date.now();
const samples = [];
const run = { polling: true };
const poll = (async () => {
  while (run.polling) {
    const ids = await chromium.swEval('chrome.debugger.getTargets().then((ts) => ts.filter((t) => t.attached && t.tabId != null).map((t) => t.tabId))');
    samples.push({ t: Date.now() - t0, attached: (ids || []).length > 0 });
    await sleep(100);
  }
})();

const calls = [];
const call = async (name, fn) => {
  const start = Date.now() - t0;
  const r = await runCall({ expired: false }, fn); // as server.ts runs each tool call
  calls.push({ name, start, end: Date.now() - t0 });
  return r;
};
const think = (s) => sleep(s * 1000);

await call('navigate', () => c.navigate('https://turboai.dev/blog'));
await think(6);
const snap = await call('snapshot', () => c.snapshot({ search: 'bopbop' }));
await think(8);
const ref = /link "[^"]*" \[(e\d+)\]/.exec(snap)?.[1];
await call('act click', () => c.act([{ click: ref || 'css=a[href*="/blog/"]' }]));
await think(10);
await call('read', () => c.text({ format: 'markdown', maxChars: 4000 }));
await think(15); // the agent writes its answer
const taskEnd = Date.now() - t0;
await sleep(45_000); // the session stays open while the user reads the answer
await browser.close(); // session end
await sleep(BANNER_LINGER + 1000);
run.polling = false;
await poll;
await chromium.close();

// banner: attached now, or attached at some point in the last 5 s
const lastOn = [];
let last = -Infinity;
for (const s of samples) {
  if (s.attached) last = s.t;
  lastOn.push(s.t - last <= BANNER_LINGER);
}
let bannerMs = 0;
let attachedMs = 0;
for (let i = 1; i < samples.length; i++) {
  const dt = samples[i].t - samples[i - 1].t;
  if (lastOn[i - 1]) bannerMs += dt;
  if (samples[i - 1].attached) attachedMs += dt;
}
const busyMs = calls.reduce((n, x) => n + x.end - x.start, 0);
const result = {
  idleDetachMs: process.env.BBM_IDLE_DETACH_MS ?? 'default',
  taskMs: taskEnd,
  busyMs,
  attachedMs,
  bannerMs,
  observedMs: samples.at(-1).t,
  calls,
  samples: samples.map((s, i) => [s.t, s.attached ? 1 : 0, lastOn[i] ? 1 : 0]),
};
console.log(JSON.stringify({ ...result, samples: undefined }, null, 1));
if (out) writeFileSync(out, JSON.stringify(result));
process.exit(0);
