// bopbop "agent working" overlay. Runs in bopbop's isolated world of the top frame (the server installs it with the
// first state it shows). It draws the bopbop pointer (the logo arrow), a status pill, an edge glow (WebGL in a
// Worker, CSS fallback), a scan wave and a "<Agent> + bopbop is working" tab label.
// - Top layer (popover), closed shadow root, pointer-events: none, page CSS cannot reach it.
// - Every state has a LEASE: the server renews it every second. Without renewals the overlay calms down
//   (1.8 s), shows "Paused · lost connection" (3.5 s) and removes itself. It never waits for a "done".
// - Web vitals: created after `load`, no input listeners, no layout effect on the page, GPU layers only while
//   something moves.
// Entry: globalThis.__bbmOv(msg), msg.t = ev | renew | click | hide | cancel | clear | off | debug.
(() => {
  if (/** @type {any} */ (globalThis).__bbmOv) return;

  const TOK = { go: '#00e03a', go1: '#00ff41', go2: '#00cc33', ink: '#0d0d0d', sky: '#38bdf8', vi: '#a78bfa', amb: '#fbbf24', grey: '#9aa1ad' };
  // "Go" palette for the edge glow: [c1, c2] per state and page brightness
  const PAL = {
    dark: { acting: ['#00e03a', '#38bdf8'], thinking: ['#38bdf8', '#a78bfa'], handoff: ['#38bdf8', '#7dd3fc'], error: ['#fbbf24', '#f59e0b'] },
    light: { acting: ['#00a82b', '#0891b2'], thinking: ['#0891b2', '#7c3aed'], handoff: ['#0284c7', '#0891b2'], error: ['#d97706', '#b45309'] },
  };
  const COLOR = { acting: 'green', thinking: 'violet', handoff: 'sky', error: 'amber', lost: 'grey', idle: 'grey', stopped: 'grey' };
  // ms. The server renews every 1 s; 1.8 s without renewal = stale (motion stops), lease end = lost.
  const T = { stale: 1800, calm: 5000, lostShow: 3000, idleShow: 2200, stoppedShow: 1200, clearShow: 900, fade: 600, slim: 2500 };
  const EASE_X = 'cubic-bezier(.45,.05,.2,1)';
  const EASE_Y = 'cubic-bezier(.25,.75,.3,1)';
  const EASE_OUT = 'cubic-bezier(.2,.8,.2,1)';
  const EASE_SPRING = 'cubic-bezier(.34,1.56,.64,1)';

  // ---- WebGL edge glow (stringified into a Worker) ----
  function glowRenderer(canvas, post) {
    // No GPU (software GL: SwiftShader, llvmpipe; CI runners, VMs, remote desktops): a WebGL frame costs the page
    // CPU time every vsync and delays its interactions. Report it; the overlay uses the static CSS glow instead.
    const gl = canvas.getContext('webgl', {
      premultipliedAlpha: true,
      alpha: true,
      antialias: false,
      powerPreference: 'low-power',
      failIfMajorPerformanceCaveat: true,
    });
    const info = gl && gl.getExtension('WEBGL_debug_renderer_info');
    const renderer = gl ? String(gl.getParameter(info ? info.UNMASKED_RENDERER_WEBGL : gl.RENDERER)) : '';
    if (!gl || /swiftshader|llvmpipe|softpipe|software|basic render/i.test(renderer)) {
      post({ type: 'nogl', renderer });
      return null;
    }
    const vs = 'attribute vec2 a;void main(){gl_Position=vec4(a,0.,1.);}';
    // The noise is sampled on a circle (cos a, sin a): continuous all the way round. Feeding the raw atan() angle
    // made a seam at the middle of the left edge, where atan jumps from +pi to -pi.
    const fs = `precision mediump float;
    uniform vec2 uRes,uView,uCur;uniform float uT,uInt,uPulse,uPulseR,uMaxA,uW;uniform vec3 uC1,uC2;
    float h(vec2 p){return fract(sin(dot(p,vec2(127.1,311.7)))*43758.5453);}
    float n(vec2 p){vec2 i=floor(p),f=fract(p);f=f*f*(3.-2.*f);return mix(mix(h(i),h(i+vec2(1,0)),f.x),mix(h(i+vec2(0,1)),h(i+vec2(1,1)),f.x),f.y);}
    void main(){
      vec2 p=gl_FragCoord.xy/uRes*uView; p.y=uView.y-p.y;
      float d=min(min(p.x,uView.x-p.x),min(p.y,uView.y-p.y));
      float ang=atan(p.y-uView.y*.5,p.x-uView.x*.5);
      vec2 cs=vec2(cos(ang),sin(ang));
      float fl=n(cs*1.6+vec2(uT*.6,uT*.25))*.6+n(cs*4.3+vec2(-uT*1.3,uT*.4))*.4;
      float w=uW*(.45+.9*fl);
      float g=exp(-d/w)*(.3+.7*fl);
      float cd=length(p-uCur);
      g*=1.+1.8*exp(-cd/280.);
      g+=uPulse*exp(-abs(cd-uPulseR)/36.)*exp(-d/46.)*1.6;
      g*=uInt;
      vec3 col=mix(uC1,uC2,.5+.5*sin(ang*2.+uT*.5));
      float a=clamp(g,0.,uMaxA);
      gl_FragColor=vec4(col*a,a);
    }`;
    const sh = (t, s) => {
      const o = gl.createShader(t);
      gl.shaderSource(o, s);
      gl.compileShader(o);
      return o;
    };
    const pr = gl.createProgram();
    gl.attachShader(pr, sh(gl.VERTEX_SHADER, vs));
    gl.attachShader(pr, sh(gl.FRAGMENT_SHADER, fs));
    gl.linkProgram(pr);
    gl.useProgram(pr);
    gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
    const U = {};
    for (const k of ['uRes', 'uView', 'uCur', 'uT', 'uInt', 'uPulse', 'uPulseR', 'uC1', 'uC2', 'uMaxA', 'uW']) U[k] = gl.getUniformLocation(pr, k);
    const S = {
      view: [1, 1],
      t: 0,
      speed: 1,
      speedT: 1,
      int: 0,
      intT: 0,
      c1: [0, 0.88, 0.23],
      c2: [0.22, 0.74, 0.97],
      c1T: [0, 0.88, 0.23],
      c2T: [0.22, 0.74, 0.97],
      cur: [0, 0],
      curT: [0, 0],
      pulse: 0,
      pulseR: 0,
      still: false,
      maxA: 0.75,
      w: 20,
      paused: false,
    };
    let raf = 0,
      last = 0;
    const lerp = (a, b, k) => a + (b - a) * k;
    function frame(now) {
      const dt = Math.min(0.05, last ? (now - last) / 1000 : 0.016);
      last = now;
      const k = S.still ? 1 : 1 - Math.exp(-dt * 4),
        kc = S.still ? 1 : 1 - Math.exp(-dt * 7);
      S.speed = lerp(S.speed, S.speedT, k);
      if (!S.still) S.t += dt * S.speed;
      S.int = lerp(S.int, S.intT, k);
      for (let i = 0; i < 3; i++) {
        S.c1[i] = lerp(S.c1[i], S.c1T[i], k);
        S.c2[i] = lerp(S.c2[i], S.c2T[i], k);
      }
      S.cur[0] = lerp(S.cur[0], S.curT[0], kc);
      S.cur[1] = lerp(S.cur[1], S.curT[1], kc);
      S.pulse *= Math.exp(-dt * 2.6);
      S.pulseR += dt * 900;
      gl.viewport(0, 0, canvas.width, canvas.height);
      gl.uniform2f(U.uRes, canvas.width, canvas.height);
      gl.uniform2f(U.uView, S.view[0], S.view[1]);
      gl.uniform2f(U.uCur, S.cur[0], S.cur[1]);
      gl.uniform1f(U.uT, S.t);
      gl.uniform1f(U.uInt, S.int);
      gl.uniform1f(U.uPulse, S.still ? 0 : S.pulse);
      gl.uniform1f(U.uPulseR, S.pulseR);
      gl.uniform1f(U.uMaxA, S.maxA);
      gl.uniform1f(U.uW, S.w);
      gl.uniform3fv(U.uC1, S.c1);
      gl.uniform3fv(U.uC2, S.c2);
      gl.clearColor(0, 0, 0, 0);
      gl.clear(gl.COLOR_BUFFER_BIT);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
      const settled =
        S.paused ||
        (Math.abs(S.int - S.intT) < 0.003 && (S.intT === 0 || S.still) && S.pulse < 0.01 && Math.abs(S.c1[0] - S.c1T[0]) + Math.abs(S.c2[0] - S.c2T[0]) < 0.01);
      raf = settled ? 0 : requestAnimationFrame(frame);
    }
    const kick = () => {
      if (!raf && !S.paused) {
        last = 0;
        raf = requestAnimationFrame(frame);
      }
    };
    return function msg(m) {
      if (m.type === 'size') {
        canvas.width = m.w;
        canvas.height = m.h;
        S.view = [m.vw, m.vh];
      }
      if (m.type === 'state') Object.assign(S, m.s);
      if (m.type === 'cur') S.curT = [m.x, m.y];
      if (m.type === 'pulse') {
        S.pulse = 1;
        S.pulseR = 0;
      }
      if (m.type === 'stop') {
        S.paused = true;
        return;
      }
      kick();
    };
  }

  // ---- motion helpers: transform/opacity with the Web Animations API (compositor, no per-frame JS) ----
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  // Fitts-like: longer moves take longer. The server waits for the pointer before it clicks, so this is capped.
  const travelMs = (dist) => Math.round(Math.min(420, Math.max(240, 200 + dist * 0.3)));
  const t3 = (x, y) => `translate3d(${x}px,${y}px,0)`;
  const pointRect = (x, y, pad = 14) => ({ left: x - pad, right: x + pad, top: y - pad, bottom: y + pad, width: pad * 2, height: pad * 2 });
  function curXY(el) {
    const m = new DOMMatrixReadOnly(getComputedStyle(el).transform);
    return { x: m.m41, y: m.m42 };
  }
  // a GPU layer only while the element moves (idle layers cost every frame commit: INP at slow CPUs)
  function moving(el, anim) {
    el.classList.add('mv');
    return anim.finished.catch(() => {}).finally(() => el.getAnimations().length <= 1 && el.classList.remove('mv'));
  }
  function axis(el, prop, to, dur, easing, delay = 0) {
    const from = curXY(el)[prop];
    const t = (v) => (prop === 'x' ? `translate3d(${v}px,0,0)` : `translate3d(0,${v}px,0)`);
    for (const a of el.getAnimations()) a.cancel();
    el.style.transform = t(to);
    if (!dur) return Promise.resolve();
    return moving(el, el.animate([{ transform: t(from) }, { transform: t(to) }], { duration: dur, easing, delay, fill: 'backwards' }));
  }
  const moveXY = (xEl, yEl, x, y, dur, delay = 0) => Promise.all([axis(xEl, 'x', x, dur, EASE_X, delay), axis(yEl, 'y', y, dur, EASE_Y, delay)]);
  function swapText(el, text) {
    if (el.textContent === text) return;
    el.textContent = text;
    el.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 180, easing: EASE_OUT });
  }
  // DOM without innerHTML (pages with Trusted Types)
  function h(tag, cls, ...kids) {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    e.append(...kids);
    return e;
  }
  function svg(tag, attrs, ...kids) {
    const e = document.createElementNS('http://www.w3.org/2000/svg', tag);
    for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, String(v));
    e.append(...kids);
    return e;
  }

  const CSS = `
  :host { all: initial !important; display: block !important; position: fixed !important; inset: 0 !important; width: 100vw !important; height: 100vh !important;
          max-width: none !important; max-height: none !important; margin: 0 !important; padding: 0 !important; border: 0 !important; background: transparent !important;
          overflow: visible !important; pointer-events: none !important; contain: strict !important; z-index: 2147483647 !important; visibility: visible !important;
          opacity: 1 !important; transform: none !important; filter: none !important; zoom: var(--bb-unzoom, 1) !important; }
  /* inner-context !important beats the page's !important on the host; nothing is inherited from the page past .wrap */
  .wrap { all: initial; position: fixed; inset: 0; display: block; pointer-events: none; font-family: system-ui, ui-sans-serif, sans-serif; font-size: 12px;
          line-height: normal; color: #f5f7fa; -webkit-text-size-adjust: none; text-size-adjust: none; -webkit-font-smoothing: antialiased; direction: ltr;
          transition: opacity ${T.fade}ms; }
  * { box-sizing: border-box; }
  .wrap.gone, .wrap.shot { opacity: 0; }
  .wrap.shot { transition: none; }
  .wrap[data-mode=cursor] .glow, .wrap[data-mode=cursor] .glowcss, .wrap[data-mode=cursor] .tabl, .wrap.minimal .glow, .wrap.minimal .glowcss,
  .wrap.minimal .scan, .wrap.minimal .tabl { display: none; }
  .ax { position: absolute; left: 0; top: 0; }
  .mv { will-change: transform; }
  canvas.glow { position: absolute; inset: 0; width: 100vw; height: 100vh; transition: opacity .5s; }
  .glowcss { position: absolute; inset: 0; display: none; opacity: 0; transition: opacity .6s; }
  .glowcss i { position: absolute; display: block; }
  .glowcss .t, .glowcss .b { left: 0; right: 0; height: 36px; } .glowcss .l, .glowcss .r { top: 0; bottom: 0; width: 36px; }
  .glowcss .t { top: 0; background: linear-gradient(180deg, var(--g1), transparent); } .glowcss .b { bottom: 0; background: linear-gradient(0deg, var(--g2), transparent); }
  .glowcss .l { left: 0; background: linear-gradient(90deg, var(--g2), transparent); } .glowcss .r { right: 0; background: linear-gradient(270deg, var(--g1), transparent); }
  .css .glow { display: none; } .css .glowcss { display: block; } .css.on .glowcss { opacity: .55; }
  .ptr { position: absolute; left: 0; top: 0; transform-origin: 0 0; }
  .ptr svg { position: absolute; left: 0; top: 0; overflow: visible; display: block; filter: drop-shadow(0 1px 1.5px rgba(0,0,0,.45)) drop-shadow(0 0 6px rgba(0,224,58,.45)); }
  .lost .ptr, .idle .ptr, .stopped .ptr { filter: grayscale(1) brightness(1.1); opacity: .7; }
  .stale .ico { animation-play-state: paused; } .stale .ptr { opacity: .8; }
  .ring { position: absolute; left: -18px; top: -18px; width: 36px; height: 36px; border-radius: 50%; border: 2px solid ${TOK.go}; opacity: 0; }
  .scan { position: absolute; left: 0; top: 0; width: 100px; height: 40px; opacity: 0; transform-origin: 0 0;
          background: linear-gradient(180deg, transparent, rgba(0,224,58,.10) 85%, rgba(0,224,58,.8) 98%, transparent); }
  .pillpos { position: absolute; left: 0; top: 0; transition: transform 240ms ${EASE_OUT}; }
  .pill { display: inline-flex; align-items: center; gap: 7px; max-width: 260px; height: auto; min-height: 26px; padding: 0 10px 0 3px; border-radius: 6px;
          background: rgba(13,13,13,.92); color: #f5f7fa; font: 600 12px/26px system-ui, ui-sans-serif, sans-serif; letter-spacing: normal; text-transform: none; word-spacing: normal;
          white-space: nowrap; box-shadow: 0 0 0 1px var(--ring, rgba(0,224,58,.45)), 0 6px 18px rgba(0,0,0,.3); }
  .who { flex: none; display: inline-flex; align-items: center; gap: 5px; height: 20px; padding: 0 6px; border-radius: 4px; background: ${TOK.go};
         color: #04111f; font: 800 10.5px/20px ui-monospace, monospace; letter-spacing: normal; text-transform: none; }
  .ico { width: 6px; height: 6px; background: #04111f; transform: rotate(45deg); flex: none; }
  .thinking .ico { animation: spin 1.2s linear infinite; }
  .txt { overflow: hidden; text-overflow: ellipsis; max-width: 200px; }
  .thinking .pill { --ring: rgba(167,139,250,.55); } .handoff .pill { --ring: rgba(56,189,248,.6); }
  .error .pill { --ring: rgba(251,191,36,.7); } .lost .pill, .idle .pill, .stopped .pill { --ring: rgba(154,161,173,.5); }
  .lost .who, .idle .who, .stopped .who { filter: grayscale(1); }
  @keyframes spin { to { transform: rotate(405deg); } }
  .tabl { position: absolute; left: 50%; top: 0; display: flex; align-items: center; gap: 6px; height: 22px; padding: 0 11px 0 9px; margin-left: calc(var(--tw, 140px) / -2);
          border-radius: 0 0 9px 9px; background: rgba(13,13,13,.9); box-shadow: 0 0 0 1px var(--tc, rgba(0,224,58,.5)), 0 4px 14px rgba(0,0,0,.25);
          font: 700 11px/22px system-ui, ui-sans-serif, sans-serif; color: #f5f7fa; white-space: nowrap;
          transform: translate3d(0,-100%,0); transition: transform 320ms ${EASE_OUT}, opacity 300ms; opacity: 0; }
  .tabl.show { transform: translate3d(0,0,0); opacity: 1; } .tabl.show.slim { transform: translate3d(0,-18px,0); }
  .tabl.away { transform: translate3d(0,-100%,0) !important; opacity: 0 !important; }
  .tdot { width: 7px; height: 7px; border-radius: 50%; background: var(--tc, ${TOK.go}); } .tplus { color: #9aa1ad; font-weight: 600; } .tbb { color: #d6dbe3; font-weight: 600; }
  .noagent .tname, .noagent .tplus { display: none; }
  .thinking .tabl { --tc: ${TOK.vi}; } .handoff .tabl { --tc: ${TOK.sky}; } .error .tabl { --tc: ${TOK.amb}; } .lost .tabl, .idle .tabl, .stopped .tabl { --tc: ${TOK.grey}; }
  .rm .scan { display: none !important; } .rm .ico { animation: none !important; }
  .hide { opacity: 0; }
  `;

  let inst = null;
  /** @type {{ msg: any, at: number } | null} */
  let pending = null;
  let waiting = false;

  function create() {
    const o = { client: '', mode: 'full', rm: false, dark: false };
    // ---- DOM ----
    const ARW = 'M0 0 L0 28 L7 21 L12 31 L18 28 L13 18 L23 18 Z'; // the arrow of the bopbop icon; the tip is (0,0)
    const pointer = svg(
      'svg',
      { width: 24, height: 32, viewBox: '0 0 24 32' },
      svg(
        'defs',
        {},
        svg(
          'linearGradient',
          { id: 'gA', x1: 0, y1: 0, x2: 1, y2: 1 },
          svg('stop', { offset: 0, 'stop-color': TOK.go1 }),
          svg('stop', { offset: 1, 'stop-color': TOK.go2 }),
        ),
      ),
      svg('path', { d: ARW, fill: 'none', stroke: '#fff', 'stroke-width': 6, 'stroke-linejoin': 'round', opacity: 0.9 }),
      svg('path', { d: ARW, fill: 'url(#gA)', stroke: TOK.ink, 'stroke-width': 2.6, 'stroke-linejoin': 'round' }),
    );
    const canvas = h('canvas', 'glow');
    const glowcss = h('div', 'glowcss', h('i', 't'), h('i', 'r'), h('i', 'b'), h('i', 'l'));
    const tname = h('b', 'tname');
    const tabl = h('div', 'tabl', h('i', 'tdot'), tname, h('span', 'tplus', '+'), h('span', 'tbb', 'bopbop is working'));
    const scan = h('div', 'scan');
    const ring = h('div', 'ring');
    const ptr = h('div', 'ptr hide', pointer);
    const cx = h('div', 'ax'),
      cy = h('div', 'ax', ring, ptr);
    cx.append(cy);
    const txt = h('span', 'txt');
    const pill = h('div', 'pill hide', h('span', 'who', h('i', 'ico'), h('span', '', 'bopbop')), txt);
    const pillpos = h('div', 'pillpos', pill);
    const px = h('div', 'ax'),
      py = h('div', 'ax', pillpos);
    px.append(py);
    const wrap = h('div', 'wrap', canvas, glowcss, tabl, scan, cx, px);

    // host: top layer, closed shadow root, styles through adoptedStyleSheets (not blocked by style-src)
    const host = document.createElement('bopbop-overlay');
    host.setAttribute('popover', 'manual');
    host.setAttribute('aria-hidden', 'true');
    host.style.cssText =
      'all:initial;display:block;position:fixed;inset:0;width:100vw;height:100vh;max-width:none;max-height:none;margin:0;padding:0;border:0;background:transparent;overflow:visible;pointer-events:none;contain:strict;z-index:2147483647;';
    const root = host.attachShadow({ mode: 'closed' });
    const sheet = new CSSStyleSheet();
    sheet.replaceSync(CSS);
    root.adoptedStyleSheets = [sheet];
    root.append(wrap);
    // html{zoom} would scale the host (a child of <html>); browser zoom (Ctrl+) is the user's choice and stays
    const z = /** @type {any} */ (document.documentElement).currentCSSZoom || 1;
    if (z !== 1) host.style.setProperty('--bb-unzoom', String(1 / z));
    document.documentElement.appendChild(host);
    const promote = () => {
      try {
        if (host.matches(':popover-open')) host.hidePopover();
        host.showPopover();
      } catch {}
    };
    promote();

    // page brightness: the computed background of html/body (transparent = light)
    const lum = (c) => {
      const m = /rgba?\(([\d.]+),\s*([\d.]+),\s*([\d.]+)(?:,\s*([\d.]+))?/.exec(c);
      if (!m || m[4] === '0') return null;
      return (0.2126 * +m[1] + 0.7152 * +m[2] + 0.0722 * +m[3]) / 255;
    };
    const L =
      lum(getComputedStyle(document.body || document.documentElement).backgroundColor) ?? lum(getComputedStyle(document.documentElement).backgroundColor);
    o.dark = L !== null && L < 0.45;

    let state = null,
      shown = false,
      dead = false,
      pos = { x: innerWidth * 0.6, y: innerHeight * 0.42 };
    let leaseT = 0,
      staleT = 0,
      calmT = 0,
      decayT = 0,
      slimT = 0,
      leaseUntil = 0,
      calmed = false; // thinking went calm (5 s): renewals do not wake it up

    // ---- glow: WebGL in a Worker, else CSS (never WebGL on the main thread: it costs the page frames) ----
    let send = (_m) => {},
      worker = null,
      blobUrl = '',
      glowKind = 'css';
    function startGlow() {
      try {
        const off = canvas.transferControlToOffscreen();
        const src = `${glowRenderer.toString()}\nlet m;onmessage=(e)=>{if(e.data.type==='init'){m=glowRenderer(e.data.canvas,(x)=>postMessage(x));return;}m&&m(e.data);};`;
        blobUrl = URL.createObjectURL(new Blob([src], { type: 'text/javascript' }));
        worker = new Worker(blobUrl); // CSP worker-src may block it -> CSS glow
        worker.onmessage = (e) => e.data.type === 'nogl' && useCss();
        worker.onerror = () => useCss();
        worker.postMessage({ type: 'init', canvas: off }, [off]);
        // oxlint-disable-next-line unicorn/require-post-message-target-origin -- a Worker, not a window
        send = (m) => worker.postMessage(m);
        glowKind = 'worker';
      } catch {
        useCss();
      }
    }
    function useCss() {
      wrap.classList.add('css');
      send = () => {};
      glowKind = 'css';
      try {
        worker?.terminate();
      } catch {}
    }
    const size = () => send({ type: 'size', w: Math.ceil(innerWidth / 4), h: Math.ceil(innerHeight / 4), vw: innerWidth, vh: innerHeight });
    const hex = (c) => [1, 3, 5].map((i) => parseInt(c.slice(i, i + 2), 16) / 255);
    function glow(st, int, extra = {}) {
      const on = o.mode === 'full' && !wrap.classList.contains('minimal') && int > 0;
      wrap.classList.toggle('on', on);
      const P = PAL[o.dark ? 'dark' : 'light'];
      const [a, b] = P[st] || P.acting;
      wrap.style.setProperty('--g1', a + '88');
      wrap.style.setProperty('--g2', b + '88');
      const s = {
        c1T: hex(a),
        c2T: hex(b),
        intT: on ? int : 0,
        still: o.rm,
        maxA: o.dark ? 0.75 : 0.55,
        w: o.dark ? 20 : 15,
        speedT: { acting: 1.2, thinking: 0.35, handoff: 0.5, error: 2 }[st] ?? 0.4,
        paused: false,
        ...extra,
      };
      if (o.rm) Object.assign(s, { int: s.intT, c1: s.c1T, c2: s.c2T });
      send({ type: 'state', s });
    }

    // ---- placement ----
    void moveXY(cx, cy, pos.x, pos.y, 0);
    void moveXY(px, py, pos.x, pos.y, 0);
    // visible part of the target, at least 28 px
    function visRect(r) {
      const Lf = Math.max(r.left, 6),
        Tp = Math.max(r.top, 6),
        Rr = Math.min(r.right, innerWidth - 6),
        B = Math.min(r.bottom, innerHeight - 6);
      const mx = (Lf + Rr) / 2,
        my = (Tp + B) / 2,
        w = Math.max(Rr - Lf, 28),
        hh = Math.max(B - Tp, 28);
      return { left: mx - w / 2, right: mx + w / 2, top: my - hh / 2, bottom: my + hh / 2, width: w, height: hh };
    }
    // the pill never covers the target or the pointer; it prefers the pointer's tail
    function placePill(x, y, rect) {
      const b = pill.getBoundingClientRect(),
        w = b.width,
        hh = b.height,
        m = 8;
      const r = rect || pointRect(x, y, 22);
      const pw = 24,
        ph = 32;
      const P = { left: x - 3, top: y - 3, right: x + pw, bottom: y + ph };
      const U = { left: Math.min(r.left, P.left), top: Math.min(r.top, P.top), right: Math.max(r.right, P.right), bottom: Math.max(r.bottom, P.bottom) };
      const hit = (ax, ay, q) => ax < q.right && ax + w > q.left && ay < q.bottom && ay + hh > q.top;
      const cands = [
        [x + 8, P.bottom + 3],
        [x + pw + 4, y + ph - 12],
        [x - w - 6, y + ph - 12],
        [x + 14, U.bottom + 8],
        [x - w + 10, U.bottom + 8],
        [x + 14, U.top - 8 - hh],
        [U.right + 10, y - hh / 2],
        [U.left - 10 - w, y - hh / 2],
      ];
      let off = { x: 24, y: 32 };
      for (const [ax, ay] of cands) {
        if (ax >= m && ay >= m && ax + w <= innerWidth - m && ay + hh <= innerHeight - m && !hit(ax, ay, r) && !hit(ax, ay, P)) {
          off = { x: ax - x, y: ay - y };
          break;
        }
      }
      pillpos.style.transform = t3(off.x, off.y);
    }
    // ---- tab label ----
    function tabLabel(bump) {
      tname.textContent = (o.client || '').slice(0, 16);
      tabl.classList.toggle('noagent', !o.client);
      tabl.style.setProperty('--tw', tabl.getBoundingClientRect().width + 'px');
      tabl.classList.add('show');
      if (bump) {
        tabl.classList.remove('slim');
        clearTimeout(slimT);
        slimT = setTimeout(() => tabl.classList.add('slim'), T.slim);
      }
    }
    // out of the way when the pointer or the target comes within 70 px
    function tabAvoid(x, y, r) {
      const w = parseFloat(tabl.style.getPropertyValue('--tw')) || 140;
      const b = { left: innerWidth / 2 - w / 2, right: innerWidth / 2 + w / 2, bottom: 22 },
        pad = 70;
      const near =
        (y - pad < b.bottom + 4 && x > b.left - pad && x < b.right + pad) || (r && r.top < b.bottom + 12 && r.right > b.left - 12 && r.left < b.right + 12);
      tabl.classList.toggle('away', !!near);
    }

    // ---- state + lease ----
    const STATES = ['acting', 'thinking', 'handoff', 'error', 'lost', 'idle', 'stopped'];
    function setState(s, label) {
      if (s !== 'thinking') {
        clearTimeout(calmT);
        if (state === 'thinking') wrap.classList.remove('stale');
      }
      state = s;
      wrap.classList.remove(...STATES);
      wrap.classList.add(s);
      if (label != null) swapText(txt, String(label).slice(0, 80));
    }
    function lease(ms) {
      clearTimeout(leaseT);
      clearTimeout(staleT);
      leaseUntil = ms ? Date.now() + ms : 0;
      if (wrap.classList.contains('stale') && !(state === 'thinking' && calmed)) {
        wrap.classList.remove('stale');
        if (state) glow(state, state === 'thinking' ? 0.75 : 1);
      }
      if (ms) {
        leaseT = setTimeout(checkLease, ms + 20);
        staleT = setTimeout(stale, Math.min(T.stale, ms - 200));
      }
    }
    // no heartbeat for a while: stop suggesting progress before the lease runs out
    function stale() {
      if (dead || !leaseUntil) return;
      wrap.classList.add('stale');
      glow(state, 0.3, { speedT: 0.05 });
    }
    // every motion stops where it is
    function freeze() {
      for (const el of [cx, cy, px, py]) {
        const c = curXY(el);
        for (const a of el.getAnimations()) a.cancel();
        el.style.transform = t3(c.x, c.y);
        el.classList.remove('mv');
      }
      pos = { x: curXY(cx).x, y: curXY(cy).y };
    }
    function checkLease() {
      if (!leaseUntil || dead) return;
      const left = leaseUntil - Date.now();
      if (left > 0) {
        clearTimeout(leaseT);
        leaseT = setTimeout(checkLease, left + 20);
        return;
      }
      decay('lost', 'Paused · lost connection', T.lostShow);
    }
    function decay(kind, label, showMs) {
      if (dead) return;
      clearTimeout(decayT);
      lease(0);
      freeze();
      wrap.classList.remove('stale');
      setState(kind, label);
      glow(null, 0);
      tabLabel(false);
      placePill(pos.x, pos.y);
      decayT = setTimeout(() => destroy(false), showMs);
    }
    function show() {
      clearTimeout(decayT);
      wrap.classList.remove('gone');
      if (shown) return;
      shown = true;
      ptr.classList.remove('hide');
      pill.classList.remove('hide');
      if (!o.rm)
        moving(
          ptr,
          ptr.animate(
            [
              { opacity: 0, transform: 'scale(.5)' },
              { opacity: 1, transform: 'scale(1)' },
            ],
            { duration: 280, easing: EASE_SPRING },
          ),
        );
    }
    function destroy(now) {
      if (!dead) {
        dead = true;
        for (const t of [leaseT, staleT, calmT, decayT, slimT]) clearTimeout(t);
        removeEventListener('resize', size);
        document.removeEventListener('visibilitychange', onVis);
        document.removeEventListener('fullscreenchange', onFs);
      }
      if (now) return finish();
      wrap.classList.add('gone');
      setTimeout(finish, T.fade);
    }
    let finished = false;
    function finish() {
      if (finished) return;
      finished = true;
      try {
        send({ type: 'stop' });
        worker?.terminate();
        if (blobUrl) URL.revokeObjectURL(blobUrl);
      } catch {}
      host.remove();
      if (inst === api) inst = null;
    }
    // background tab: on return check the lease at once (no replay of missed motion)
    function onVis() {
      if (!document.hidden) checkLease();
    }
    function onFs() {
      wrap.classList.toggle('minimal', !!document.fullscreenElement);
      promote();
      glow(state, state ? 1 : 0);
    }
    // no pointer, key, wheel or touch listeners: the overlay never sits in the page's input path
    addEventListener('resize', size);
    document.addEventListener('visibilitychange', onVis);
    document.addEventListener('fullscreenchange', onFs);
    startGlow();
    size();
    send({ type: 'cur', x: pos.x, y: pos.y });

    function scrollFx(dir) {
      if (o.rm) return;
      const w = innerWidth,
        [a, b] = dir > 0 ? [innerHeight, -40] : [-40, innerHeight];
      moving(
        scan,
        scan.animate(
          [
            { transform: `${t3(0, a)} scale(${w / 100},1)`, opacity: 0 },
            { opacity: 1, offset: 0.2 },
            { opacity: 1, offset: 0.8 },
            { transform: `${t3(0, b)} scale(${w / 100},1)`, opacity: 0 },
          ],
          { duration: 720, easing: 'cubic-bezier(.45,0,.55,1)' },
        ),
      );
      glow('acting', 1, { speedT: 3.5 * dir });
    }

    function event(e) {
      if (dead) return false;
      o.rm = matchMedia('(prefers-reduced-motion: reduce)').matches;
      wrap.classList.toggle('rm', o.rm);
      if (e.client !== undefined) o.client = String(e.client || '');
      if (e.mode && e.mode !== o.mode) {
        o.mode = e.mode;
        wrap.dataset.mode = e.mode;
      }
      const s = e.state;
      if (s === 'idle') {
        decay('idle', 'Paused · idle', T.idleShow);
        return true;
      }
      if (e.lease !== undefined) lease(e.lease);
      tabLabel(s !== state);
      if (s === 'acting') {
        show();
        promote(); // a page dialog opened later sits above us
        setState('acting', e.label ?? 'Working');
        glow('acting', 1);
        if (e.scan) scrollFx(e.scan);
        if (e.x == null) {
          placePill(pos.x, pos.y);
          return true;
        }
        const vr = visRect(e.rect || pointRect(e.x, e.y, 10));
        const dist = Math.hypot(e.x - pos.x, e.y - pos.y);
        pos = { x: e.x, y: e.y };
        placePill(e.x, e.y, vr);
        tabAvoid(e.x, e.y, vr);
        send({ type: 'cur', x: e.x, y: e.y });
        const dur = o.rm || e.instant || document.hidden ? 0 : travelMs(dist);
        void moveXY(px, py, e.x, e.y, Math.max(0, dur - 50), dur ? 50 : 0);
        if (!dur) {
          void moveXY(cx, cy, e.x, e.y, 0);
          return true;
        }
        // The server clicks when the pointer is there and one frame later: nothing of ours moves or changes
        // style in the frame that shows the click's result (else that frame comes one vsync later: INP).
        const arrived = moveXY(cx, cy, e.x, e.y, dur).then(() => new Promise((r) => requestAnimationFrame(r)));
        return Promise.race([arrived, sleep(dur + 150)]).then(() => true);
      }
      if (s === 'thinking') {
        show();
        calmed = false;
        setState('thinking', 'Thinking');
        glow('thinking', 0.75);
        // long thinking: the agent may be gone without telling us (Esc between calls): stop suggesting progress
        clearTimeout(calmT);
        calmT = setTimeout(() => {
          if (state !== 'thinking' || dead) return;
          calmed = true;
          wrap.classList.add('stale');
          glow('thinking', 0.3, { speedT: 0.05 });
          swapText(txt, 'Waiting for the agent');
        }, T.calm);
        placePill(pos.x, pos.y, pointRect(pos.x, pos.y, 26));
        return true;
      }
      if (s === 'error') {
        show();
        setState('error', e.label ?? 'Something went wrong');
        glow('error', 0.9);
        placePill(pos.x, pos.y, e.rect ? visRect(e.rect) : pointRect(pos.x, pos.y, 22));
        if (!o.rm)
          pill.animate(
            [0, -5, 5, -4, 4, -2, 0].map((x) => ({ transform: `translate3d(${x}px,0,0)` })),
            { duration: 380 },
          );
        return true;
      }
      return false;
    }
    // The pulse starts one frame after the click's own frame: an animation that starts in the frame which shows
    // the result of the click makes that frame one vsync later (INP +16 ms).
    function click() {
      requestAnimationFrame(() =>
        requestAnimationFrame(() => {
          if (dead) return;
          send({ type: 'pulse' });
          if (o.rm) return;
          moving(
            ptr,
            ptr.animate([{ transform: 'scale(1)' }, { transform: 'scale(.82)', offset: 0.35 }, { transform: 'scale(1)' }], { duration: 220, easing: EASE_OUT }),
          );
          moving(
            ring,
            ring.animate(
              [
                { opacity: 0.95, transform: 'scale(.3)' },
                { opacity: 0, transform: 'scale(1.7)' },
              ],
              { duration: 420, easing: EASE_OUT },
            ),
          );
        }),
      );
    }
    // screenshots: hidden, and resolved after a frame without it
    // (a background tab may get no frames: never wait more than 100 ms)
    function hide(on) {
      wrap.classList.toggle('shot', !!on);
      const frames = new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
      return Promise.race([frames, sleep(100)]).then(() => true);
    }
    function debug() {
      const cs = getComputedStyle(txt);
      const tb = tabl.getBoundingClientRect(),
        cb = pill.getBoundingClientRect(),
        pb = pointer.getBoundingClientRect();
      const vis = (el) => getComputedStyle(el).display !== 'none';
      return {
        state,
        label: txt.textContent,
        stale: wrap.classList.contains('stale'),
        hidden: wrap.classList.contains('shot'),
        pointerAt: [Math.round(curXY(cx).x), Math.round(curXY(cy).y)],
        color: COLOR[state] || null,
        glow: glowKind,
        mode: o.mode,
        dark: o.dark,
        layers: [...root.querySelectorAll('*')].filter((el) => getComputedStyle(el).willChange !== 'auto').length,
        viewport: { w: innerWidth, h: innerHeight },
        tab: {
          text: [...tabl.children]
            .filter(vis)
            .map((el) => el.textContent)
            .filter(Boolean)
            .join(' '),
          slim: tabl.classList.contains('slim'),
          away: tabl.classList.contains('away'),
          visibleHeight: Math.max(0, Math.round(tb.bottom)),
        },
        metrics: {
          fontSize: cs.fontSize,
          letterSpacing: cs.letterSpacing,
          textTransform: cs.textTransform,
          wordSpacing: cs.wordSpacing,
          fontFamily: cs.fontFamily,
          chip: [Math.round(cb.width), Math.round(cb.height)],
          pointer: [Math.round(pb.width), Math.round(pb.height)],
        },
      };
    }
    const api = {
      event,
      renew: (ms) => {
        if (dead) return false;
        if (leaseUntil) lease(ms);
        return true;
      },
      click,
      hide,
      decay,
      destroy,
      debug,
      get dead() {
        return dead;
      },
    };
    return api;
  }

  function flush() {
    waiting = false;
    const p = pending;
    pending = null;
    if (!p) return;
    const left = p.msg.lease - (Date.now() - p.at);
    if (left <= 0) return; // the server stopped renewing while the page loaded
    handle({ ...p.msg, lease: left, instant: true });
  }
  function handle(msg) {
    // create after `load`: an overlay made at DOMContentLoaded delays the page's LCP
    if (document.readyState !== 'complete') {
      pending = { msg, at: Date.now() };
      if (!waiting) {
        waiting = true;
        addEventListener('load', () => setTimeout(flush, 0), { once: true });
      }
      return true;
    }
    if (inst?.dead) inst.destroy(true); // still fading out: a new state starts a new overlay
    if (!inst && !['acting', 'thinking', 'error'].includes(msg.state)) return false;
    inst ||= create();
    return inst.event(msg);
  }

  /** @param {any} msg */
  function entry(msg) {
    switch (msg.t) {
      case 'ev':
        return handle(msg);
      case 'renew':
        if (pending) {
          pending.at = Date.now();
          return true;
        }
        return inst ? inst.renew(msg.lease) : false;
      case 'click':
        inst?.click();
        return !!inst;
      case 'hide':
        return inst ? inst.hide(msg.on) : false;
      case 'cancel':
        pending = null;
        inst?.decay('stopped', 'Stopped', T.stoppedShow);
        return !!inst;
      case 'clear':
        pending = null;
        inst?.decay('stopped', 'Disconnected', T.clearShow);
        return !!inst;
      case 'off':
        pending = null;
        inst?.destroy(true);
        inst = null;
        return true;
      case 'debug':
        return inst ? inst.debug() : null;
    }
    return false;
  }
  /** @type {any} */ (globalThis).__bbmOv = entry;
})();
