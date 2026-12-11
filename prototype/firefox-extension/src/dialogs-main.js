// MAIN-world shim for alert/confirm/prompt (an extension cannot answer a native dialog in Firefox).
// The isolated world writes the policy to <html data-bbm-dialog>; each dialog is logged to data-bbm-dialog-log.
// Limits: the page can see the override; a dialog opened before document_start is not covered.
(() => {
  const html = () => document.documentElement;
  // the policy the agent set in this document, else the tab's answer the add-on gave at document start
  const policy = () => {
    try {
      return JSON.parse(html()?.dataset.bbmDialog || 'null') ?? window.__bbmDialogDefault ?? null;
    } catch {
      return null;
    }
  };
  const log = (entry) => {
    const l = JSON.parse(html().dataset.bbmDialogLog || '[]');
    l.push(entry);
    html().dataset.bbmDialogLog = JSON.stringify(l);
  };
  // the originals come back when the agent hands the tab back to the user (background.js Session.end)
  const native = { alert: window.alert, confirm: window.confirm, prompt: window.prompt };
  (window.__bbmUnhooks ??= []).push(() => {
    Object.assign(window, native);
    delete html()?.dataset.bbmDialog;
    delete window.__bbmDialogDefault;
    delete html()?.dataset.bbmDialogLog;
  });
  window.alert = function (message) {
    log({ type: 'alert', message: String(message ?? ''), accept: true });
  };
  window.confirm = function (message) {
    const accept = !!policy()?.accept;
    log({ type: 'confirm', message: String(message ?? ''), accept });
    return accept;
  };
  window.prompt = function (message, def) {
    const p = policy();
    const accept = !!p?.accept;
    const text = accept ? (p.text ?? def ?? '') : null;
    log({ type: 'prompt', message: String(message ?? ''), accept, text });
    return text;
  };
})();
