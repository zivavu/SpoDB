import assert from 'node:assert/strict';
import test from 'node:test';
import { fetchPlaylistRows, playlistId } from './spotify.mjs';
import { parseLocal, parseRows, toLink, toUri } from './uri.mjs';

const ROW = { artist: 'a', album: 'b', title: 'c: d/e+f', duration: 1 };

test('plus means space, other links are ignored, bad rows are flagged', () => {
  assert.equal(parseLocal('spotify:local:a:b:c+d:1').title, 'c d');
  assert.equal(parseLocal('https://open.spotify.com/track/123'), null);
  assert.ok(parseLocal('spotify:local:a:b:c').malformed);
  assert.ok(parseLocal('spotify:local:a:b:%E0%A4%A:1').malformed);
});

test('copied rows are read with either line ending, in both forms', () => {
  const rows = parseRows(`${toUri(ROW)}\r\n\r\n${toLink(ROW)}\r\n`);
  assert.deepEqual(rows.map(({ raw, ...row }) => row), [ROW, ROW]);
});

test('reading a playlist follows its pages, skips null items and keeps the token on Spotify', async () => {
  const uri = toUri(ROW), base = 'https://api.spotify.com/v1/playlists/pl/items';
  const pages = {
    [`${base}?limit=100`]: { items: [{ item: { uri, name: 'x' } }, { item: null }, { item: { uri: 'spotify:track:1', name: 'x' } }], next: `${base}?offset=100` },
    [`${base}?offset=100`]: { items: [{ track: { uri, name: 'cut' } }], next: null },
  };
  const rows = await fetchPlaylistRows('t', 'pl', async (u) => ({ ok: true, json: async () => pages[u] }));
  assert.deepEqual(rows.map((r) => [r.title, r.apiName, r.position]), [[ROW.title, 'x', 0], [ROW.title, 'cut', 3]]);
  const evil = async () => ({ ok: true, json: async () => ({ items: [], next: 'https://example.com/' }) });
  await assert.rejects(fetchPlaylistRows('t', 'pl', evil), /Unexpected next-page host/);
});

test('a long playlist is read a few pages at a time, in order', async () => {
  let size = 1234, busy = 0, most = 0;
  const api = async (url) => {
    const q = new URL(url).searchParams, limit = Number(q.get('limit')), offset = Number(q.get('offset') ?? 0);
    most = Math.max(most, ++busy);
    await new Promise((r) => setTimeout(r, Math.random() * 8));
    busy--;
    const total = size;
    // Someone adds songs while the last page is being read.
    if (offset === 1200) size = 1450;
    const items = Array.from({ length: Math.max(0, Math.min(limit, size - offset)) }, (_, i) => ({ item: { uri: toUri({ ...ROW, duration: offset + i }), name: 'x' } }));
    return { ok: true, json: async () => ({ total, items, next: offset + limit < size ? `https://api.spotify.com/v1/x?limit=${limit}&offset=${offset + limit}` : null }) };
  };
  const rows = await fetchPlaylistRows('t', 'pl', api);
  assert.deepEqual(rows.map((r) => r.duration), Array.from({ length: 1450 }, (_, i) => i));
  assert.ok(most > 1 && most <= 8, `${most} at once`);

  let asked = 0;
  const failing = async (url) => (++asked > 3 ? { ok: false, status: 429, headers: new Headers({ 'retry-after': '7' }), text: async () => '' } : api(url));
  await assert.rejects(fetchPlaylistRows('t', 'pl', failing), (e) => e.retryAfter === 7);
  await new Promise((r) => setTimeout(r, 30));
  assert.ok(asked <= 11, 'stops asking after a refusal');
});

test('a playlist can be given as a link, a URI or an id', () => {
  const id = '37i9dQZF1DXcBWIGoYBM5M';
  for (const s of [id, `spotify:playlist:${id}`, `https://open.spotify.com/playlist/${id}?si=x`]) assert.equal(playlistId(s), id);
  assert.throws(() => playlistId('nope'));
});
