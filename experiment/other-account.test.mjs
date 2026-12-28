import assert from 'node:assert/strict';
import test from 'node:test';
import { toUri } from '../src/uri.mjs';
import { check, testRows } from './other-account.mjs';

/** Answers like Spotify's API. A number for `items` or `meta` is an error status. */
const spotify = ({ owner = 'friend', collaborative = false, meta, items = testRows().map(toUri) } = {}) => async (url) => {
  const { pathname } = new URL(url);
  const send = (status, body) => ({ ok: status === 200, status, json: async () => body, text: async () => 'no' });
  if (pathname === '/v1/me') return send(200, { id: 'me' });
  if (!pathname.endsWith('/items')) return send(meta ?? 200, { owner: owner && { id: owner }, collaborative });
  return Array.isArray(items) ? send(200, { items: items.map((uri) => ({ item: { uri } })), next: null }) : send(items, {});
};
const run = async (options) => (await check('token', 'x', spotify(options))).ok;

test('passes only when every row comes back from another account', async () => {
  assert.equal(testRows().length, 5);
  assert.equal(await run(), true);
  assert.equal(await run({ items: testRows().map((r) => toUri(r).replaceAll('%20', '+')) }), true);
  assert.equal(await run({ items: testRows().slice(1).map(toUri) }), false);
  assert.equal(await run({ items: [] }), false);
  assert.equal(await run({ items: 403 }), false);
});

test('a setup that proves nothing is not a pass or a failure', async () => {
  assert.equal(await run({ owner: 'me' }), null);
  assert.equal(await run({ owner: null }), null);
  assert.equal(await run({ collaborative: true }), null);
  assert.equal(await run({ meta: 404 }), null);
  await assert.rejects(run({ items: 429 }), /429/);
});
