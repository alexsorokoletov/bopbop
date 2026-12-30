// The toolbar popup: the agents' tab requests that wait for the user. Agent and page text is only ever set as text.
import type { PopupRequest } from './sw.ts';

function el(tag: string, text = '', className = '') {
  const e = document.createElement(tag);
  e.textContent = text;
  e.className = className;
  return e;
}

let shown = '';
let timer: ReturnType<typeof setTimeout> | undefined;
async function send(message: object) {
  const list = await chrome.runtime.sendMessage<object, PopupRequest[]>(message);
  const next = JSON.stringify(list ?? []);
  if (next !== shown) {
    render(list ?? []); // the same list stays as it is: no lost focus or click
    if (shown) holdShare(); // not on the first list: nothing changed under the pointer
  }
  shown = next;
  // An agent that is connecting, or a site the user is opening: Share appears without opening the popup again.
  clearTimeout(timer);
  if (list?.some((r) => !r.connected || !r.tab)) timer = setTimeout(() => void send({ type: 'list' }), 1000);
  return list ?? [];
}

// The list changed while the user looks at it: a click already on its way must not share what they have not read.
function holdShare() {
  const buttons = document.querySelectorAll<HTMLButtonElement>('button.share');
  for (const b of buttons) b.disabled = true;
  setTimeout(() => {
    for (const b of buttons) b.disabled = false;
  }, 800);
}

function render(list: PopupRequest[]) {
  document.getElementById('list')!.replaceChildren(...(list.length ? list.map(card) : [el('p', 'No agent asks for a tab.', 'request')]));
}

function card(r: PopupRequest) {
  const box = el('section', '', 'request');
  const title = el('h1', r.agent);
  if (r.project) title.append(el('span', ` · ${r.project}`, 'soft'));
  title.append(el('span', ' asks for a tab', 'soft'));
  box.append(title);
  const { tab } = r;
  if (tab) {
    const p = el('p', '', 'tab');
    p.append(el('b', tab.host), el('span', tab.title, 'soft'));
    box.append(p);
  } else box.append(el('p', `No open tab matches “${r.match}”. Open the site, then click the bopbop icon again.`));
  if (r.reason) box.append(el('p', `Agent says: ${r.reason}`, 'soft'));
  if (!r.connected) box.append(el('p', 'This agent is not connected now. Try again in a few seconds.'));
  const buttons = el('div', '', 'buttons');
  const button = (name: string, className: string, answer: object) => {
    const b = el('button', name, className);
    b.onclick = async () => {
      if (!(await send({ type: 'answer', id: r.id, ...answer })).length) window.close();
    };
    buttons.append(b);
  };
  if (tab && r.connected) button('Share', 'share', { share: true, tabId: tab.id, origin: tab.origin });
  button('Not now', '', { share: false });
  box.append(buttons);
  return box;
}

void send({ type: 'list' }).then(() => (document.body.dataset.ready = '1'));
