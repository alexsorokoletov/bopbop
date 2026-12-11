// Popup workaround (agent tabs only). A synthetic click cannot open a popup, so catch window.open and
// target=_blank link activations and ask the extension to open the tab (tabs.create with openerTabId).
(() => {
  if (window.__bbmPopupHook) return;
  window.__bbmPopupHook = true;
  const ask = (url) => document.dispatchEvent(new CustomEvent('__bbm_popup', { detail: new URL(url, location.href).href }));
  const open = window.open;
  window.open = function (url, target, features) {
    if (url && (!target || target === '_blank')) {
      ask(url);
      return null;
    }
    return open.call(this, url, target, features);
  };
  addEventListener(
    'click',
    (e) => {
      const a = e.target.closest?.('a[target=_blank][href]');
      if (!a || e.isTrusted) return; // a trusted click opens it natively
      e.preventDefault();
      ask(a.href);
    },
    true,
  );
})();
