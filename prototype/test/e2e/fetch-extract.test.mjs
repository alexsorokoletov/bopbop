// fetch (a request from the tab, with its cookies), extract with selector + fields (repeated cards as rows),
// eval output size, and closing every other tab.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startServer } from '../../../fixtures/server.mjs';
import { launchChromium } from '../../src/cdp/browser.ts';
import { Controller, makeDeny } from '../../src/controller.ts';
import { capText } from '../../src/format.ts';

let srv, browser, c;
before(async () => {
  srv = await startServer({ port: 0 });
  browser = await launchChromium({});
  c = new Controller(browser);
  await c.init();
});
after(async () => {
  await browser?.close();
  await srv?.close();
});

const FIELDS = { title: '.title', url: '.title@href', price: 're:\\$([\\d,.]+)', cond: '.cond', id: '@data-id', img: 'img@src' };

test('extract with selector returns one row per visible card, fields by selector, attribute and regex', async () => {
  await c.navigate(`${srv.base}/listing-cards/`);
  const out = JSON.parse(await c.extract({ selector: 'li.card', fields: FIELDS }));
  assert.equal(out.total, 3);
  assert.equal(out.rows.length, 3);
  assert.deepEqual(out.rows[0], {
    title: 'Mac Studio M2 Max 64GB',
    url: `${srv.base}/item/101`,
    price: '1,450.00',
    cond: 'Used',
    id: '101',
    img: `${srv.base}/img/101.jpg`,
  });
  assert.equal(out.rows[1].price, '2,100');
  assert.equal(out.rows[2].url, 'https://example.com/item/103');
  assert.equal(out.rows[2].price, null);
  assert.equal(out.rows[2].img, null);
});

test('extract with selector and no fields gives each item text; maxRows limits rows but not total', async () => {
  await c.navigate(`${srv.base}/listing-cards/`);
  const out = JSON.parse(await c.extract({ selector: 'li.card', maxRows: 2 }));
  assert.equal(out.total, 3);
  assert.equal(out.rows.length, 2);
  assert.match(out.rows[0].text, /^Mac Studio M2 Max 64GB \$1,450\.00 Used 601 comments$/);
});

test('extract fields ":scope" and "." mean the item itself', async () => {
  await c.navigate(`${srv.base}/listing-cards/`);
  const out = JSON.parse(await c.extract({ selector: 'a.title', fields: { text: ':scope', same: '.', url: '@href' } }));
  assert.deepEqual(out.rows[0], { text: 'Mac Studio M2 Max 64GB', same: 'Mac Studio M2 Max 64GB', url: `${srv.base}/item/101` });
});

test('text= matches text written with &nbsp; (HN "601&nbsp;comments")', async () => {
  await c.navigate(`${srv.base}/listing-cards/`);
  const r = await c.act([{ click: 'text=601 comments' }], { snapshot: 'none' });
  assert.ok(r.ok, r.text);
  assert.equal(await c.evaluate({ expression: 'location.hash' }), '#comments-101');
});

test('extract with a selector that matches nothing says so', async () => {
  await c.navigate(`${srv.base}/listing-cards/`);
  await assert.rejects(c.extract({ selector: 'li.nope' }), /no element matches li\.nope/);
});

test('fetch a same-origin JSON URL (relative) returns status, type and body', async () => {
  await c.navigate(`${srv.base}/listing-cards/`);
  const out = await c.fetch({ url: '/api/health' });
  assert.match(out, /^200 application\/json/);
  assert.match(out, /"ok":\s*true/);
});

test('fetch a same-origin page without CORS headers works (the request has the page origin)', async () => {
  await c.navigate(`${srv.base}/agent-ux/`);
  const out = await c.fetch({ url: `${srv.base}/listing-cards/` });
  assert.match(out, /^200 text\/html/);
  assert.match(out, /Mac Studio M2 Max 64GB/);
  assert.doesNotMatch(out, /<li/, 'html comes back as text, not markup');
});

test('fetch html with selector + fields extracts rows from the fetched page', async () => {
  await c.navigate(`${srv.base}/agent-ux/`);
  const out = await c.fetch({ url: '/listing-cards/', selector: 'li.card', fields: FIELDS });
  const json = JSON.parse(out.slice(out.indexOf('\n') + 1));
  assert.equal(json.total, 3);
  assert.equal(json.rows[0].url, `${srv.base}/item/101`);
  assert.equal(json.rows[1].price, '2,100');
});

test('a cross-origin fetch that fails names both origins and says to open a tab on the target', async () => {
  await c.navigate(`${srv.base}/agent-ux/`);
  await assert.rejects(
    c.fetch({ url: `${srv.altBase}/listing-cards/` }),
    (e) => e.message.includes(`cross-origin fetch from ${srv.base} to ${srv.altBase} failed`) && e.message.includes(`tabs action=new url=${srv.altBase}/`),
  );
});

test('fetch maxChars cuts the body and says how much is left', async () => {
  await c.navigate(`${srv.base}/agent-ux/`);
  const out = await c.fetch({ url: '/listing-cards/', maxChars: 20 });
  assert.match(out, /… \(\d+ more chars; use maxChars\)$/);
});

test('fetch obeys the allowlist', async () => {
  const c2 = new Controller(browser, { allow: [`${srv.base}`] });
  await c2.init();
  await c2.navigate(`${srv.base}/agent-ux/`);
  await assert.rejects(c2.fetch({ url: `${srv.altBase}/api/health` }), /not in the allowlist/);
});

test('under BBM_GUARD fetch allows GET only', async () => {
  const c3 = new Controller(browser, { deny: makeDeny('shop-social') });
  await c3.init();
  await c3.navigate(`${srv.base}/agent-ux/`);
  assert.match(await c3.fetch({ url: '/api/health' }), /^200/);
  await assert.rejects(c3.fetch({ url: '/api/submit', method: 'POST', body: '{}' }), /blocked_by_policy: POST requests/);
});

test('under the allowlist, fetch does not follow a redirect to another origin', async () => {
  const c2 = new Controller(browser, { allow: [`${srv.base}`] });
  await c2.init();
  await c2.navigate(`${srv.base}/agent-ux/`);
  const to = encodeURIComponent(`${srv.altBase}/api/health`);
  await assert.rejects(c2.fetch({ url: `/api/redirect?to=${to}` }), /redirect.*not followed/);
});

test('without a policy, fetch follows redirects', async () => {
  await c.navigate(`${srv.base}/agent-ux/`);
  assert.match(await c.fetch({ url: '/api/redirect?to=/api/health' }), /^200/);
});

test('a response that never ends times out', async () => {
  await c.navigate(`${srv.base}/agent-ux/`);
  const t0 = Date.now();
  await assert.rejects(c.fetch({ url: '/api/stall', timeout: 1000 }), /timed out after 1000 ms/);
  assert.ok(Date.now() - t0 < 5000);
});

test('fetched html: links resolve against its <base href>', async () => {
  await c.navigate(`${srv.base}/agent-ux/`);
  const r = await c.fetch({ url: '/base-href/', selector: 'li.item', fields: { url: 'a@href' } });
  assert.match(r, new RegExp(`"url":"${srv.base}/listing-cards/item/1"`));
});

test('css=... >> nth=1 picks the second match (0-based)', async () => {
  await c.navigate(`${srv.base}/listing-cards/`);
  const r = await c.evaluate({ expression: '(el) => el.getAttribute("data-id")', ref: 'css=li.card >> nth=1' });
  assert.equal(r, '102');
});

test('nth= after a text= or role= part is refused (it would pick from the older css matches)', async () => {
  await c.navigate(`${srv.base}/listing-cards/`);
  await assert.rejects(c.evaluate({ expression: '(el) => el.outerHTML', ref: 'css=li.card >> text=Mac Studio >> nth=0' }), /nth=/);
});

test('capText leaves short text alone and marks cut text', () => {
  assert.equal(capText('abc', 10), 'abc');
  assert.equal(capText('x'.repeat(30), 10), 'x'.repeat(10) + '\n… (20 more chars; use maxChars)');
});

test('closeOthers closes every tab but the current one', async () => {
  await c.newTab(`${srv.base}/agent-ux/`);
  await c.newTab(`${srv.base}/listing-cards/`);
  const keep = c.current;
  const n = await c.closeOthers();
  assert.ok(n >= 2, `closed ${n}`);
  assert.deepEqual([...c.tabs.keys()], [keep]);
  assert.equal(browser.listTabs().length, 1);
});
