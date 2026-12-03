// Records the "agent working" overlay demo: a real bopbop session (Controller + overlay driver) on turboai.dev,
// captured with CDP screencast and encoded with ffmpeg. Usage: node scripts/record-overlay-demo.mjs <out.mp4>
// Demo content rule: turboai.dev only, no other sites or windows.
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { execFileSync } from 'node:child_process';
import { launchChromium } from '../src/cdp/browser.ts';
import { Controller } from '../src/controller.ts';
import { Overlay, agentName } from '../src/overlay.ts';

const out = resolve(process.argv[2] || 'overlay-demo.mp4');
const SITE = 'https://turboai.dev/';
const W = 1280,
  H = 800;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const browser = await launchChromium({ args: ['--use-angle=metal', '--enable-gpu', '--ignore-gpu-blocklist', `--window-size=${W},${H}`] });
const overlay = new Overlay('full');
overlay.client = agentName('claude-code');
const c = new Controller(browser, { overlay });
await c.init();
await c.navigate('about:blank', undefined, { snapshot: 'none' }).catch(() => {});
const tab = await c.tab();
await tab.root.send('Emulation.setDeviceMetricsOverride', { width: W, height: H, deviceScaleFactor: 1, mobile: false });

const dir = mkdtempSync(join(tmpdir(), 'bbm-demo-'));
const frames = [];
tab.root.on('Page.screencastFrame', ({ data, metadata, sessionId }) => {
  const f = join(dir, `f${String(frames.length).padStart(5, '0')}.jpg`);
  writeFileSync(f, Buffer.from(data, 'base64'));
  frames.push({ f, t: metadata.timestamp });
  tab.root.send('Page.screencastFrameAck', { sessionId }).catch(() => {});
});

// a tool call as the MCP server runs it: thinking between calls
const call = async (fn) => {
  const tok = overlay.callStart();
  try {
    return await fn();
  } finally {
    overlay.callEnd(tab, tok);
  }
};

await c.navigate(SITE, undefined, { snapshot: 'none' });
await sleep(800);
await tab.root.send('Page.startScreencast', { format: 'jpeg', quality: 85, maxWidth: W, maxHeight: H, everyNthFrame: 1 });
await call(() => c.snapshot({ mode: 'interactive' }));
await sleep(1600);
await call(() => c.act([{ scroll: 'page', dy: 0.6 }], { snapshot: 'none' }));
await sleep(1500);
await call(() => c.act([{ scroll: 'page', dy: -0.6 }], { snapshot: 'none' }));
await sleep(1200);
await call(() => c.act([{ hover: 'text=Read the harness guide' }], { snapshot: 'none' }));
await sleep(1400);
await call(() => c.act([{ hover: 'text=Browse version trackers' }], { snapshot: 'none' }));
await sleep(1400);
await call(() => c.act([{ click: 'text=Harness' }], { snapshot: 'none' })); // a page of the same site
await sleep(2000);
await call(() => c.snapshot({ mode: 'interactive' }));
await sleep(6500); // thinking -> calm at 5 s
await sleep(6000); // idle at 10 s -> gone
await tab.root.send('Page.stopScreencast');
await browser.close();

// constant 30 fps: each frame shown until the next one
const list = frames.map((fr, i) => `file '${fr.f}'\nduration ${((frames[i + 1]?.t ?? fr.t + 0.1) - fr.t).toFixed(4)}`).join('\n');
writeFileSync(join(dir, 'list.txt'), list + `\nfile '${frames.at(-1).f}'\n`);
execFileSync('ffmpeg', [
  '-y',
  '-loglevel',
  'error',
  '-f',
  'concat',
  '-safe',
  '0',
  '-i',
  join(dir, 'list.txt'),
  '-vf',
  'fps=30,format=yuv420p',
  '-c:v',
  'libx264',
  '-crf',
  '23',
  '-movflags',
  '+faststart',
  out,
]);
rmSync(dir, { recursive: true, force: true });
console.log(`wrote ${out} (${frames.length} frames)`);
process.exit(0);
