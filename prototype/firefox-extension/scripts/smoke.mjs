#!/usr/bin/env node
// Smoke test: the real bopbop MCP server (BBM_BROWSER=firefox) drives a real Firefox through the built extension.
//
//   node firefox-extension/scripts/smoke.mjs [--headed] [--out DIR] [--keep] [--bidi | --attach]
//
// Throwaway Firefox profile, BiDi for setup only by default: see harness.mjs.
// --bidi requests server-launched BiDi mode and adds the BiDi checks (docs/firefox-mode.md).
// --attach runs the same BiDi checks in attach mode (BBM_FIREFOX_BIDI) against a Firefox without the launched prefs.
// Flow on the repo fixture login-form: tabs label -> navigate -> snapshot -> act type (timed) -> act click -> fixture state
// check -> screenshot -> tabs list -> timer-update click -> virtual-list scroll until -> CSS hover menu; the tools Firefox
// does not support yet must not be listed.
// Output: OUT/log.txt, OUT/results.json, OUT/NN-<tool>.txt (each tool result), OUT/screenshot.jpg. Exit 0 = all pass.
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { attachServer, launch, launchServer, REPO } from './harness.mjs';
import { FirefoxBidi } from '../../src/firefox/bidi.ts';

const { startServer } = await import(join(REPO, 'fixtures/server.mjs'));
const { checkTask } = await import(join(REPO, 'bench/check.mjs'));

const args = process.argv.slice(2);
const headed = args.includes('--headed');
const keep = args.includes('--keep');
const attach = args.includes('--attach');
const bidi = args.includes('--bidi') || attach;
const outArg = args.indexOf('--out');
const OUT = outArg >= 0 ? args[outArg + 1] : join(tmpdir(), `bopbop-ff-smoke-${Date.now()}`);
mkdirSync(OUT, { recursive: true });

const lines = [];
const log = (s) => {
  const l = `[${new Date().toISOString().slice(11, 23)}] ${s}`;
  lines.push(l);
  console.log(l);
};
const results = [];
const check = (name, ok, evidence) => {
  results.push({ name, ok: !!ok, evidence });
  log(`${ok ? 'PASS' : 'FAIL'} ${name}${evidence ? ` — ${String(evidence).split('\n')[0].slice(0, 160)}` : ''}`);
};

const fx = await startServer({ port: 0, spaDelay: [300, 600] });
log(`fixtures on ${fx.base}`);
let h;
try {
  const serverEnv = { BBM_UPLOAD_ROOTS: resolve(OUT) };
  h = attach ? await attachServer({ log, serverEnv }) : bidi ? await launchServer({ log, serverEnv }) : await launch({ dir: OUT, headed, keep, log });
  check('add-on installs (throwaway profile)', h.installed === 'bopbop@bopbop.dev', h.installed);
  check('extension pairs with the server (HMAC, version handshake)', h.paired, h.build);
  let n = 0;
  const call = async (name, a) => {
    const r = await h.call(name, a);
    writeFileSync(join(OUT, `${String(++n).padStart(2, '0')}-${name}.txt`), r.text);
    return r;
  };

  const lab = await call('tabs', { action: 'label', label: 'FX' });
  check('tabs label (tab group name)', !lab.isError, lab.text);

  const nav = await call('navigate', { url: `${fx.base}/login-form/` });
  check('navigate returns a snapshot', !nav.isError && /textbox "Username"/.test(nav.text), nav.text.split('\n')[0]);

  const snap = await call('snapshot', {});
  const ref = (re) => /\[((?:f\d+)?e\d+)\]/.exec(snap.text.split('\n').find((l) => re.test(l)) || '')?.[1];
  const user = ref(/textbox "Username"/);
  const pass = ref(/textbox "Password"/);
  const submit = ref(/button "(Sign in|Log in|Login|Submit)/i);
  check('snapshot has refs for username, password, submit', user && pass && submit, `${user} ${pass} ${submit}`);

  const typeT0 = Date.now();
  const typed = await call('act', {
    steps: [
      { type: user, text: 'bench_user' },
      { type: pass, text: 'S3cure!pass#42' },
    ],
  });
  check(`act type (${bidi ? 'trusted' : 'synthetic'} input)`, !typed.isError, typed.text.split('\n').slice(0, 2).join(' | '));
  // the agent tab is in the background, where Firefox runs page timers at most once a second: the quiet wait
  // must not depend on them (it took ~1 s per step before 0.1.2)
  const typeMs = Date.now() - typeT0;
  // trusted typing (BiDi) sends one key action per character
  const typeLimit = bidi ? 2000 : 1200;
  check(`act type: 2 steps in a background tab under ${typeLimit} ms`, typeMs < typeLimit, `${typeMs} ms`);

  const clicked = await call('act', { steps: [{ click: submit }] });
  check(
    `act click (${bidi ? 'trusted' : 'synthetic'} click submits the form)`,
    !clicked.isError && /Welcome back/.test(clicked.text),
    clicked.text.split('\n').slice(0, 3).join(' | '),
  );

  const st = await (await fetch(`${fx.base}/api/state?task=login-form`)).json();
  const verdict = checkTask('login-form', st);
  check('fixture state check: login-form passed', verdict.pass, JSON.stringify(verdict.details ?? st).slice(0, 200));

  const shot = await call('screenshot', {});
  const img = shot.content.find((c) => c.type === 'image');
  if (img) writeFileSync(join(OUT, 'screenshot.jpg'), Buffer.from(img.data, 'base64'));
  check('screenshot returns a JPEG', !shot.isError && img && Buffer.from(img.data, 'base64').subarray(0, 2).toString('hex') === 'ffd8', shot.text);

  const list = await call('tabs', { action: 'list' });
  check('tabs list shows the agent tab', !list.isError && /login-form/.test(list.text), list.text);

  // a click whose page change comes from a short page timer (400 ms): in a background tab Firefox runs it ~1 s late,
  // and the action result must still show the change (the quiet wait counts the page's pending short timers)
  // (the page also runs a polling loop of chained 300 ms timers: it must not hold the action until max, 3 s)
  await call('navigate', { url: `${fx.base}/timer-update/` });
  const timedT0 = Date.now();
  const timed = await call('act', { steps: [{ click: 'text=Save' }] });
  const timedMs = Date.now() - timedT0;
  check(
    'act click: a change made by a short page timer is in the result',
    !timed.isError && /Saved at step 2/.test(timed.text),
    timed.text.split('\n').slice(0, 3).join(' | '),
  );
  check('act click: a page polling loop does not hold the action until max (under 2500 ms)', timedMs < 2500, `${timedMs} ms`);

  // scroll until a row deep in a 5,000-row virtual list: in a background tab Firefox runs page timers and scroll
  // events about once a second, so a page-side loop took over 30 s (bench virtual-list 0/3 before 0.1.3)
  await call('navigate', { url: `${fx.base}/virtual-list/` });
  const vsnap = await call('snapshot', { mode: 'interactive' });
  const inventory = /list "Inventory" \[(e\d+)\]/.exec(vsnap.text)?.[1];
  const vT0 = Date.now();
  const found = await call('act', { steps: [{ scroll: inventory, until: 'HAK-5638' }], snapshot: 'none' });
  const vMs = Date.now() - vT0;
  check('act scroll until: a row deep in a virtual list is found', !found.isError && /found after/.test(found.text), found.text.split('\n')[0]);
  // ~300 steps; Firefox also gives a background tab less CPU, so each step costs ~40 ms of page work
  check('act scroll until: 300 steps in a background tab under 20 s (the call limit is 30 s)', vMs < 20000, `${vMs} ms`);

  // a menu that only CSS :hover shows (bench hover-menu-keyboard 0/3 before 0.1.3)
  await call('navigate', { url: `${fx.base}/hover-menu-keyboard/` });
  const hov = await call('act', { steps: [{ hover: 'text=Account' }], snapshot: 'full' });
  check(
    'act hover: a CSS :hover menu opens (its items are in the snapshot)',
    !hov.isError && /menuitem "Billing"/.test(hov.text),
    hov.text.split('\n').slice(0, 3).join(' | '),
  );

  const tools = (await h.client.listTools()).tools.map((t) => t.name);
  if (bidi) {
    check(
      'BiDi lists 12 tools (the 8 core tools plus console, emulate, eval, network)',
      tools.slice().sort().join(',') === 'act,console,emulate,eval,extract,navigate,network,read,screenshot,snapshot,tabs,wait',
      tools.join(','),
    );
    const isTrue = (r) => !r.isError && /^true(?:\n|$)/.test(r.text);

    await call('navigate', { url: `${fx.base}/trusted-only/` });
    const trustedType = await call('act', { steps: [{ type: 'css=#message', text: 'trusted input' }] });
    const trustedClick = await call('act', { steps: [{ click: 'text=Verify input' }] });
    const trustedState = await (await fetch(`${fx.base}/api/state?task=trusted-only`)).json();
    check(
      'BiDi trusted click: isTrusted button accepts the click',
      !trustedClick.isError && trustedState.submission?.data.clicked === true,
      JSON.stringify(trustedState),
    );
    check(
      'BiDi trusted typing: isTrusted input records the text',
      !trustedType.isError && checkTask('trusted-only', trustedState).pass,
      JSON.stringify(trustedState),
    );

    // Reload to discard any CSS copies from the baseline hover check. A visible menu alone also passes with synth.js.
    await call('navigate', { url: `${fx.base}/hover-menu-keyboard/` });
    const realHover = await call('act', { steps: [{ hover: 'text=Account' }], snapshot: 'full' });
    const hoverState = await call('eval', {
      expression: `(() => {
        const copied = (rules) => [...rules].some((r) => r.cssText.includes('data-bbm-hover') || (r.cssRules && copied(r.cssRules)));
        return document.querySelector('#acct').matches(':hover') &&
          !document.querySelector('[data-bbm-hover]') && ![...document.styleSheets].some((s) => copied(s.cssRules));
      })()`,
    });
    check(
      'BiDi real hover: menu opens without the CSS copy',
      !realHover.isError && /menuitem "Billing"/.test(realHover.text) && isTrue(hoverState),
      hoverState.text,
    );

    // Firefox never drops a native HTML5 drag started by BiDi pointer actions: the server uses synthetic DragEvents
    await call('navigate', { url: `${fx.base}/drag-reorder/` });
    const dragged = await call('act', {
      steps: [
        { drag: 'text=Review PR', to: 'text=Deploy', position: 'before' },
        { drag: 'text=Write spec', to: 'text=Review PR', position: 'before' },
        { click: 'text=Save order' },
      ],
    });
    const dragState = await (await fetch(`${fx.base}/api/state?task=drag-reorder`)).json();
    check(
      'BiDi drag-reorder: native HTML5 drag and drop reorders the list',
      !dragged.isError && /native HTML5 drag/.test(dragged.text) && checkTask('drag-reorder', dragState).pass,
      JSON.stringify(dragState.submission?.data),
    );

    // input.setFiles fires a trusted change; the extension's DataTransfer + dispatchEvent fallback does not.
    const uploadFile = resolve(OUT, 'bidi-upload.txt');
    writeFileSync(uploadFile, 'BiDi upload bytes\n');
    await call('navigate', { url: `${fx.base}/file-upload/` });
    const watchUpload = await call('eval', {
      expression: `(() => {
        window.__bidiUploadTrusted = false;
        document.querySelector('#file').addEventListener('change', (e) => { window.__bidiUploadTrusted = e.isTrusted; });
        return true;
      })()`,
    });
    const upload = await call('act', { steps: [{ upload: 'css=#file', files: [uploadFile] }, { click: 'css=#up' }] });
    const uploadTrusted = await call('eval', { expression: 'window.__bidiUploadTrusted === true' });
    const uploadState = await (await fetch(`${fx.base}/api/state?task=file-upload`)).json();
    if (attach)
      // a user's profile lacks dom.file.createInChild: input.setFiles fails there and the synthetic upload takes over
      check(
        'attach upload: input.setFiles unavailable, synthetic upload sends the bytes and says so',
        isTrue(watchUpload) && !upload.isError && /used synthetic upload/.test(upload.text) && checkTask('file-upload', uploadState).pass,
        `${upload.text.split('\n')[0]} | ${JSON.stringify(uploadState)}`,
      );
    else
      check(
        'BiDi input.setFiles: trusted change and uploaded bytes',
        isTrue(watchUpload) && !upload.isError && isTrue(uploadTrusted) && checkTask('file-upload', uploadState).pass,
        JSON.stringify(uploadState),
      );

    // The native functions must still be installed: accepting via dialogs-main.js is not a BiDi pass.
    await call('navigate', { url: `${fx.base}/dialogs/` });
    const nativeDialogs = await call('eval', {
      expression: `[window.confirm, window.prompt, window.alert].every((fn) => Function.prototype.toString.call(fn).includes('[native code]'))`,
    });
    const dialogs = await call('act', { steps: [{ dialog: 'accept', text: 'Quarterly plan' }, { click: 'css=#del' }] });
    const dialogState = await (await fetch(`${fx.base}/api/state?task=dialogs`)).json();
    if (attach)
      // a user's profile has the successive-dialog limit (no BiDi event for the 2nd prompt): the shim answers
      check(
        'attach confirm and prompt: answered by the dialog shim next to trusted input',
        !isTrue(nativeDialogs) && !dialogs.isError && checkTask('dialogs', dialogState).pass,
        JSON.stringify(dialogState),
      );
    else
      check(
        'BiDi native confirm and prompt: accepted without the MAIN-world shim',
        isTrue(nativeDialogs) && !dialogs.isError && checkTask('dialogs', dialogState).pass,
        JSON.stringify(dialogState),
      );

    const evaluated = await call('eval', { expression: '6 * 7' });
    check('BiDi eval returns a value', !evaluated.isError && /^42(?:\n|$)/.test(evaluated.text), evaluated.text);

    if (!attach) {
      // the agent tab is a background tab; launched mode turns off background timer throttling (attach mode cannot)
      const timers = await call('eval', {
        expression: `(async () => { const t = performance.now(); for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 100)); return Math.round(performance.now() - t); })()`,
        timeout: 10000,
      });
      check('BiDi launched: 5 awaited 100 ms timers in a background tab under 1500 ms', !timers.isError && Number(timers.text) < 1500, timers.text);
    }

    const logged = await call('eval', { expression: `console.error('bidi-smoke-page-error')` });
    const consoleError = await call('console', { level: 'error', pattern: 'bidi-smoke-page-error' });
    check(
      'BiDi console records a page error',
      !logged.isError && !consoleError.isError && /\[error\].*bidi-smoke-page-error/.test(consoleError.text),
      consoleError.text,
    );

    await call('navigate', { url: `${fx.base}/network/` });
    const loaded = await call('wait', { text: '20 items', timeout: 5000 });
    const requests = await call('network', { pattern: '/api/slow' });
    const requestId = /^(\S+) GET 200 \S+ .*\/api\/slow/m.exec(requests.text)?.[1];
    const body = requestId ? await call('network', { id: requestId }) : requests;
    check(
      'BiDi network lists a fixture request with its response body',
      !loaded.isError && !requests.isError && !!requestId && !body.isError && /response body:\n\{.*"items".*"item 19"/s.test(body.text),
      body.text,
    );

    const viewport = await call('emulate', { width: 800, height: 600 });
    const dimensions = await call('eval', { expression: 'window.innerWidth === 800 && window.innerHeight === 600' });
    check('BiDi emulate sets the viewport', !viewport.isError && isTrue(dimensions), `${viewport.text} | ${dimensions.text}`);
    const locale = await call('emulate', { locale: 'fr-FR' });
    const language = await call('eval', { expression: `new Intl.DateTimeFormat().resolvedOptions().locale === 'fr-FR'` });
    check('BiDi emulate sets the locale', !locale.isError && isTrue(language), `${locale.text} | ${language.text}`);
    await call('emulate', { reset: true });

    if (attach) {
      await h.stopServer().catch(() => {}); // Firefox stays: it is the user's
      // the server ends its session while it shuts down: allow it a few seconds
      let freed;
      for (let i = 0; i < 10 && !(freed instanceof FirefoxBidi); i++) {
        if (i) await new Promise((r) => setTimeout(r, 500));
        freed = await FirefoxBidi.connect(h.port, { timeoutMs: 10000 }).catch((e) => e);
      }
      check(
        "attach: the server leaves the user's Firefox running and ends its BiDi session",
        h.firefoxAlive() && freed instanceof FirefoxBidi,
        freed instanceof FirefoxBidi ? 'new session ok' : String(freed?.message),
      );
      // while another WebDriver client holds the session, a new server stays extension-only and says why
      let second;
      try {
        second = freed instanceof FirefoxBidi ? await h.start() : undefined;
        const listed = second ? (await second.client.listTools()).tools.map((t) => t.name) : [];
        const said = () => !!second?.stderr.some((l) => /WebDriver session/.test(l));
        for (let i = 0; i < 20 && !said(); i++) await new Promise((r) => setTimeout(r, 100));
        check(
          'attach to a busy port: extension mode (8 tools) and a clear message',
          listed.length === 8 && second.stderr.some((l) => /already has a WebDriver session/.test(l)),
          `${listed.length} tools | ${second?.stderr.find((l) => /WebDriver session/.test(l)) || ''}`,
        );
      } finally {
        await second?.close().catch(() => {});
        if (freed instanceof FirefoxBidi) freed.close();
      }
    }
  } else {
    // tools Firefox does not support are not listed at all, so agents do not try them
    check(
      'unsupported tools are not listed (network, eval, ...)',
      !tools.includes('network') && !tools.includes('eval') && tools.includes('act'),
      tools.join(','),
    );
  }
} catch (e) {
  check('smoke run finished without an exception', false, e.stack || e.message);
} finally {
  await h?.close();
  await fx.close?.();
  const passed = results.filter((r) => r.ok).length;
  log(`${passed}/${results.length} checks passed; output in ${OUT}`);
  writeFileSync(join(OUT, 'results.json'), JSON.stringify({ headed, bidi, results }, null, 2));
  writeFileSync(join(OUT, 'log.txt'), lines.join('\n') + '\n');
  process.exit(passed === results.length ? 0 : 1);
}
