import test from 'node:test';
import assert from 'node:assert/strict';
import handler from '../api/telegram-setup.js';
import { announcementText } from '../api/_lib/announce.js';

const res = () => {
  const r = { headers: {}, statusCode: 0, body: null };
  r.setHeader = (k, v) => { r.headers[k] = v; };
  r.status = (s) => { r.statusCode = s; return r; };
  r.send = (b) => { r.body = JSON.parse(b); return r; };
  return r;
};

test('announcement text is trimmed, escaped and limited', () => {
  assert.equal(announcementText('  Hello <b>all</b> & thanks  '), 'Hello &lt;b&gt;all&lt;/b&gt; &amp; thanks');
  assert.equal(announcementText('   '), null);
  assert.equal(announcementText('x'.repeat(3501)), null);
  assert.equal(announcementText(undefined), null);
});

test('only administrators can send an announcement', async () => {
  const real = globalThis.fetch;
  globalThis.fetch = async () => ({ ok: true, json: async () => ({ signed_in: true, is_admin: false }) });
  try {
    const r = res();
    await handler({ method: 'POST', headers: { authorization: 'Bearer x' }, body: { action: 'announce', text: 'hi' } }, r);
    assert.equal(r.statusCode, 403);
    const g = res();
    await handler({ method: 'GET', headers: {} }, g);
    assert.equal(g.statusCode, 405);
  } finally { globalThis.fetch = real; }
});
