// Synthetic input in the page (isTrusted=false events), for the extension-only Firefox driver (Option 1)
// and for HTML5 drag in the BiDi driver (Firefox BiDi pointer actions do not start an HTML5 drag, bug 1515879).
// Runs next to the page agent (needs globalThis.__bbm). Exposes globalThis.__bbmSynth.
(() => {
  if (globalThis.__bbmSynth) return;
  const deepActive = () => {
    let a = document.activeElement;
    while (a && a.shadowRoot && a.shadowRoot.activeElement) a = a.shadowRoot.activeElement;
    return a || document.body;
  };
  const at = (e, opts = {}) => {
    const b = e.getBoundingClientRect();
    return {
      clientX: b.left + b.width / 2,
      clientY: b.top + (opts.position === 'before' ? b.height * 0.25 : opts.position === 'after' ? b.height * 0.75 : b.height / 2),
    };
  };
  const base = { bubbles: true, cancelable: true, composed: true };
  const mouse = (e, type, xy, extra = {}) => {
    const C = type.startsWith('pointer') ? PointerEvent : MouseEvent;
    return e.dispatchEvent(
      new C(type, { ...base, ...xy, button: 0, buttons: /down|move/.test(type) ? 1 : 0, pointerId: 1, pointerType: 'mouse', isPrimary: true, ...extra }),
    );
  };
  const focusable = (e) => e.closest('input,textarea,select,button,a[href],[tabindex],[contenteditable=""],[contenteditable=true]');

  function hoverEl(e, xy) {
    cssHover(e);
    for (const t of ['pointerover', 'pointerenter', 'mouseover', 'mouseenter', 'pointermove', 'mousemove']) mouse(e, t, xy, { buttons: 0 });
  }

  // CSS :hover for synthetic input. A script cannot set :hover, so each page rule with :hover gets a copy where
  // :hover is [data-bbm-hover] (same specificity), and the pointer's element and its ancestors get that attribute
  // until the pointer moves to another element. The copy goes right after its original rule (in @media, @layer, etc.
  // too), so the cascade order stays the same. Every hover looks again, so rules a page adds later are copied too.
  // Cross-origin style sheets cannot be read and are skipped.
  const HOVER = 'data-bbm-hover';
  const copied = new WeakSet();
  function copyHoverRules(owner) {
    let list;
    try {
      list = owner.cssRules;
    } catch {
      return; // cross-origin sheet
    }
    if (!list) return;
    for (let i = list.length - 1; i >= 0; i--) {
      const r = list[i];
      if (r.cssRules) copyHoverRules(r); // @media, @supports, @layer, @container, nested rules
      if (!(r instanceof CSSStyleRule) || copied.has(r) || !r.selectorText.includes(':hover') || r.selectorText.includes(HOVER)) continue;
      copied.add(r);
      try {
        owner.insertRule(r.cssText.replace(/:hover\b/g, `[${HOVER}]`), i + 1);
      } catch {}
    }
  }
  function cssHover(e) {
    for (const s of [...document.styleSheets, ...(document.adoptedStyleSheets || [])]) copyHoverRules(s);
    for (const n of document.querySelectorAll(`[${HOVER}]`)) n.removeAttribute(HOVER);
    for (let n = e; n; n = n.parentElement || n.getRootNode?.().host) n.setAttribute(HOVER, '');
  }

  // mods: { shiftKey, ctrlKey, altKey, metaKey } on every mouse event (the page's handlers see them).
  // detail: the click count; the second click of a double click also fires dblclick (a script click never does).
  function click(ref, mods = {}, detail = 1) {
    const p = globalThis.__bbm.point(ref, {});
    if (p.error) throw new Error(p.error);
    const e = globalThis.__bbm.el(ref);
    const xy = { clientX: p.x, clientY: p.y, ...mods };
    hoverEl(e, xy);
    const okDown = mouse(e, 'pointerdown', xy) & mouse(e, 'mousedown', xy, { detail });
    if (okDown) focusAt(e, p.x, p.y);
    mouse(e, 'pointerup', xy);
    mouse(e, 'mouseup', xy, { detail });
    // click(): runs activation behavior (links, checkboxes, submit buttons, labels)
    e.dispatchEvent(new MouseEvent('click', { ...base, ...xy, button: 0, detail }));
    if (detail === 2) e.dispatchEvent(new MouseEvent('dblclick', { ...base, ...xy, button: 0, detail }));
    return p.covered ? `covered by ${p.covered}` : '';
  }

  // A real mouse down focuses the element and puts the caret at the point; a synthetic one does neither.
  function focusAt(e, x, y) {
    const f = focusable(e);
    if (f && deepActive() !== f) f.focus();
    if (e.isContentEditable) {
      const cp = document.caretPositionFromPoint?.(x, y);
      if (cp && e.contains(cp.offsetNode)) document.getSelection().collapse(cp.offsetNode, cp.offset);
    }
  }

  function clickXY(x, y) {
    const e = document.elementFromPoint(x, y);
    if (!e) throw new Error('nothing at point');
    const xy = { clientX: x, clientY: y };
    hoverEl(e, xy);
    const okDown = mouse(e, 'pointerdown', xy) & mouse(e, 'mousedown', xy);
    if (okDown) focusAt(e, x, y); // a cancelled mouse down keeps the focus where it was
    mouse(e, 'pointerup', xy);
    mouse(e, 'mouseup', xy);
    e.dispatchEvent(new MouseEvent('click', { ...base, ...xy, button: 0, detail: 1 }));
    return e.localName;
  }

  function hover(ref) {
    const p = globalThis.__bbm.point(ref, {});
    if (p.error) throw new Error(p.error);
    hoverEl(globalThis.__bbm.el(ref), { clientX: p.x, clientY: p.y });
    return '';
  }

  // execCommand('insertText') edits like typing (undo stack, beforeinput/input events, caret) in inputs and editors.
  // contenteditable focused by script has no caret: put it at the end
  function caret(t) {
    const sel = document.getSelection();
    if (t.isContentEditable && !(sel.rangeCount && t.contains(sel.getRangeAt(0).startContainer))) {
      const r = document.createRange();
      r.selectNodeContents(t);
      r.collapse(false);
      sel.removeAllRanges();
      sel.addRange(r);
    }
  }

  function insertText(text) {
    const t = deepActive();
    caret(t);
    for (const ch of text) {
      const k = { ...base, key: ch };
      if (!t.dispatchEvent(new KeyboardEvent('keydown', k))) continue;
      t.dispatchEvent(new KeyboardEvent('keypress', k));
      if (!document.execCommand('insertText', false, ch)) {
        // fallback: value setter + input event
        if ('value' in t) {
          const proto = t.localName === 'textarea' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
          Object.getOwnPropertyDescriptor(proto, 'value').set.call(t, t.value + ch);
          t.dispatchEvent(new InputEvent('input', { ...base, data: ch, inputType: 'insertText' }));
        }
      }
      t.dispatchEvent(new KeyboardEvent('keyup', k));
    }
    return 'execCommand';
  }

  const CODES = {
    Enter: 13,
    Escape: 27,
    Tab: 9,
    Backspace: 8,
    Delete: 46,
    ArrowUp: 38,
    ArrowDown: 40,
    ArrowLeft: 37,
    ArrowRight: 39,
    Home: 36,
    End: 35,
    ' ': 32,
  };
  // A key press: events only, plus the default actions a page relies on most (synthetic keys have no default action).
  function press(combo) {
    const parts = combo === '+' ? ['+'] : combo.split('+');
    let key = parts.pop();
    if (key === 'Space') key = ' ';
    const mods = {
      ctrlKey: parts.includes('Control') || parts.includes('Ctrl'),
      metaKey: parts.includes('Meta') || parts.includes('Cmd'),
      shiftKey: parts.includes('Shift'),
      altKey: parts.includes('Alt'),
    };
    const t = deepActive();
    caret(t);
    const k = { ...base, key, code: key.length === 1 ? `Key${key.toUpperCase()}` : key, keyCode: CODES[key] ?? key.toUpperCase().charCodeAt(0), ...mods };
    const go = t.dispatchEvent(new KeyboardEvent('keydown', k));
    if (go) {
      if (key === 'Enter' && t.form && t.localName === 'input') t.form.requestSubmit();
      else if (key === 'Enter' && t.localName === 'textarea') document.execCommand('insertText', false, '\n');
      else if (key === 'Backspace') document.execCommand('delete');
      else if (key === 'Delete') document.execCommand('forwardDelete');
      else if (key === 'a' && (mods.metaKey || mods.ctrlKey)) document.execCommand('selectAll');
      else if (key === 'Tab') {
        const all = [...document.querySelectorAll('input,select,textarea,button,a[href],[tabindex]:not([tabindex="-1"])')].filter((e) => !e.disabled);
        all[(all.indexOf(t) + (mods.shiftKey ? -1 : 1) + all.length) % all.length]?.focus();
      } else if (key.length === 1 && !mods.metaKey && !mods.ctrlKey) document.execCommand('insertText', false, key);
    }
    t.dispatchEvent(new KeyboardEvent('keyup', k));
    return go ? '' : 'prevented';
  }

  // HTML5 drag: dragstart/drag on the source, dragenter/dragover/drop on the target, dragend on the source,
  // with one shared DataTransfer; plus pointer/mouse events for libraries that drag on mousemove.
  function drag(fromRef, toRef, position) {
    const a = globalThis.__bbm.el(fromRef),
      b = globalThis.__bbm.el(toRef);
    b.scrollIntoView({ block: 'nearest' });
    a.scrollIntoView({ block: 'nearest' });
    const xa = at(a),
      xb = at(b, { position });
    const dt = new DataTransfer();
    const d = (e, type, xy) => e.dispatchEvent(new DragEvent(type, { ...base, ...xy, dataTransfer: dt }));
    mouse(a, 'pointerdown', xa);
    mouse(a, 'mousedown', xa);
    if (a.draggable || a.closest('[draggable=true]')) {
      d(a, 'dragstart', xa);
      d(a, 'drag', xa);
      d(b, 'dragenter', xb);
      d(b, 'dragover', xb);
      d(b, 'drop', xb);
      d(a, 'dragend', xb);
      return 'synthetic html5 drag';
    }
    for (let i = 1; i <= 5; i++) {
      const xy = { clientX: xa.clientX + ((xb.clientX - xa.clientX) * i) / 5, clientY: xa.clientY + ((xb.clientY - xa.clientY) * i) / 5 };
      const over = document.elementFromPoint(xy.clientX, xy.clientY) || b;
      mouse(over, 'pointermove', xy);
      mouse(over, 'mousemove', xy);
    }
    mouse(b, 'pointerup', xb);
    mouse(b, 'mouseup', xb);
    return 'synthetic mouse drag';
  }

  function checked(ref) {
    const e = globalThis.__bbm.el(ref);
    return !!e.checked || e.getAttribute('aria-checked') === 'true';
  }

  function frameBox(ref) {
    const e = globalThis.__bbm.el(ref);
    const b = e.getBoundingClientRect();
    const s = getComputedStyle(e);
    // The rect includes transforms and borders; client dimensions include neither transforms nor borders.
    const width = e.clientWidth + parseFloat(s.borderLeftWidth) + parseFloat(s.borderRightWidth);
    const height = e.clientHeight + parseFloat(s.borderTopWidth) + parseFloat(s.borderBottomWidth);
    const scaleX = width ? b.width / width : 1;
    const scaleY = height ? b.height / height : 1;
    return {
      x: b.left + (e.clientLeft + parseFloat(s.paddingLeft)) * scaleX,
      y: b.top + (e.clientTop + parseFloat(s.paddingTop)) * scaleY,
      scaleX,
      scaleY,
    };
  }

  function canvasBox() {
    const b = document.querySelector('canvas').getBoundingClientRect();
    return { left: b.left, top: b.top, width: b.width, height: b.height };
  }

  // dialogs: the MAIN-world shim (dialogs-main.js) reads the policy from this attribute and logs to it
  function setDialogPolicy(p) {
    document.documentElement.dataset.bbmDialog = JSON.stringify(p);
    return '';
  }
  function takeDialogLog() {
    const log = JSON.parse(document.documentElement.dataset.bbmDialogLog || '[]');
    delete document.documentElement.dataset.bbmDialogLog;
    return log;
  }

  const origin = () => location.origin;

  globalThis.__bbmSynth = { click, clickXY, hover, insertText, press, drag, checked, frameBox, canvasBox, setDialogPolicy, takeDialogLog, origin };
})();
