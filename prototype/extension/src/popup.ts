// The toolbar popup: the agents' tab requests that wait for the user. Agent and page text is only ever set as text.
import type { PopupRequest } from './sw.ts';

function el(tag: string, text = '', className = '') {
  const e = document.createElement(tag);
  e.textContent = text;
  e.className = className;
  return e;
}

async function send(message: object) {
  const list = await chrome.runtime.sendMessage<object, PopupRequest[]>(message);
  render(list ?? []);
  return list ?? [];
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
