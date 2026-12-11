// Options page: pairing token, site access, status.
/* global browser */
const $ = (id) => document.getElementById(id);
$('build').textContent = `version ${browser.runtime.getManifest().version}`;

async function refresh() {
  const { token } = await browser.storage.local.get('token');
  if (token) $('token').placeholder = '(saved)';
  const access = await browser.permissions.contains({ origins: ['<all_urls>'] });
  $('access').hidden = access;
  const st = $('status');
  st.className = '';
  if (!token) st.textContent = 'Not paired yet: start the bopbop server once, or paste the token below.';
  else {
    const title = await browser.action.getTitle({});
    st.textContent = title.replace(/^bopbop: /, '');
    if (title.endsWith('connected') && !title.includes('no agent')) st.className = 'ok';
  }
}

$('save').onclick = async () => {
  const token = $('token').value.trim();
  if (token.length < 16) {
    $('msg').textContent = 'the token has at least 16 characters';
    return;
  }
  await browser.storage.local.set({ token, tokenSource: 'manual' });
  $('token').value = '';
  $('msg').textContent = 'saved';
  void refresh();
};
$('grant').onclick = async () => {
  await browser.permissions.request({ origins: ['<all_urls>'] });
  void refresh();
};
void refresh();
setInterval(() => void refresh(), 2000);
