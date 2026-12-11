// Isolated-world relay for popup-main.js.
/* global browser */
document.addEventListener('__bbm_popup', (e) => browser.runtime.sendMessage({ bbmPopup: e.detail }).catch(() => {}));
