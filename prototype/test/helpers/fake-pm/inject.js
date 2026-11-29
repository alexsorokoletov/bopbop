// Like a password manager's inline menu: an iframe of this extension appears when a field gets focus.
// It honours data-1p-ignore like 1Password does, except on pages with ?stubborn (a manager that ignores it).
document.addEventListener('focusin', (e) => {
  const el = e.target;
  if (!(el instanceof HTMLInputElement) || document.getElementById('fake-pm-menu')) return;
  if (el.hasAttribute('data-1p-ignore') && !location.search.includes('stubborn')) return;
  const f = document.createElement('iframe');
  f.id = 'fake-pm-menu';
  f.src = chrome.runtime.getURL('menu.html');
  f.style.cssText = 'position:absolute;top:0;right:0;width:240px;height:120px;border:1px solid #888';
  document.body.append(f);
});

// Like 1Password's sign-in helper (USO) on pages with ?uso: at load, a host element in <body> with a closed
// shadow root that holds an iframe of this extension. Page scripts cannot see that iframe.
// ?uso-sticky: it puts the host back whenever it is removed.
if (location.search.includes('uso')) {
  const add = () => {
    const host = document.createElement('com-fake-pm-uso');
    const root = host.attachShadow({ mode: 'closed' });
    const f = document.createElement('iframe');
    f.src = chrome.runtime.getURL('menu.html');
    root.append(f);
    document.body.append(host);
  };
  add();
  if (location.search.includes('uso-sticky'))
    new MutationObserver(() => document.querySelector('com-fake-pm-uso') || add()).observe(document.body, { childList: true });
}
