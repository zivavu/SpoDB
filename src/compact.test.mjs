import assert from 'node:assert/strict';
import test from 'node:test';
import { SpoDB } from './db.mjs';
import { encodeWrite, replay } from './log.mjs';
import { execute } from './shell.mjs';
import { publish } from './site.mjs';
import { fetchVersion, removePositions } from './spotify.mjs';
import { removeOld } from './tidy.mjs';
import { parseLocal, toUri } from './uri.mjs';

const SONG = 'spotify:track:1';

/** An in-memory playlist; `shift` imitates an API that counts positions differently. */
function playlist({ shift = 0, onRemove = () => {} } = {}) {
  const p = { uris: [], version: 0, requests: [] };
  p.load = async () => ({
    uris: [...p.uris], snapshot: String(p.version),
    rows: p.uris.flatMap((u, position) => { const r = u && parseLocal(u); return r ? [{ ...r, position }] : []; }),
  });
  p.read = async () => (await p.load()).rows;
  p.append = async (rows, landed) => { p.uris.push(...rows.map((r) => (typeof r === 'string' ? r : toUri(r)))); p.version++; return landed(); };
  p.removeAt = async (positions, snapshot) => {
    assert.equal(snapshot, String(p.version));
    p.requests.push(positions);
    const gone = new Set(positions.map((x) => x + shift));
    p.uris = p.uris.filter((_, i) => !gone.has(i));
    p.version++;
    onRemove(p);
  };
  return p;
}
const quick = (saved = []) => ({ backup: (u) => void saved.push(u), tries: 2, interval: 1 });

test('removes dead rows only, and keeps every value and foreign item', async () => {
  const p = playlist();
  p.uris.push(SONG, null, 'spotify:local:spodb-zi5m-00:spodb-probe:hello:100');
  const db = new SpoDB(p);
  await db.put('a', 1); await db.put('b', 'x'.repeat(500)); await db.put('a', 2);
  p.uris.push(SONG);
  await db.put('c', 3); await db.delete('c'); await db.put('b', 'y'.repeat(500));
  const before = db.scan(), full = [...p.uris], saved = [];
  assert.equal(db.garbage(), 6);
  assert.equal(await db.compact(quick(saved)), 6);
  assert.deepEqual(db.scan(), before);
  assert.deepEqual(saved, [full]);
  assert.deepEqual(p.uris.filter((u) => !u?.includes('spodb1')), [SONG, null, 'spotify:local:spodb-zi5m-00:spodb-probe:hello:100', SONG]);
  assert.equal(db.stats().deadRows, 0);
  assert.equal(p.requests[0].length, 1);
  assert.equal(await db.compact(quick()), 0);
});

test('a deleted key never comes back, wherever compaction is interrupted', async () => {
  for (let stopAt = 1; stopAt <= 4; stopAt++) {
    let n = 0;
    const p = playlist({ onRemove: () => { if (++n === stopAt) throw new Error('network'); } });
    const db = new SpoDB(p);
    await db.put('k', 'v'.repeat(500)); await db.delete('k');
    await db.compact(quick()).catch(() => {});
    assert.equal(db.has('k'), false, `stopped at request ${stopAt}`);
  }
});

test('batches hold at most 100 rows', async () => {
  const p = playlist();
  for (let i = 0; i < 250; i++) p.uris.push(...encodeWrite({ key: 'k', value: i, seq: i }).rows.map(toUri));
  const db = await new SpoDB(p).refresh();
  assert.equal(await db.compact(quick()), 249);
  assert.deepEqual(p.requests.map((r) => r.length), [1, 100, 100, 48]);
  assert.equal(db.get('k'), 249);
});

test('stops after the trial row if Spotify counts positions differently', async () => {
  const p = playlist({ shift: -1 });
  const db = new SpoDB(p);
  await db.put('live', 1);
  for (let i = 0; i < 5; i++) await db.put('k', i);
  await assert.rejects(db.compact(quick()), /Stopped/);
  assert.equal(p.requests.length, 1);
  assert.deepEqual(db.scan(), [['k', 4], ['live', 1]]);
});

test('rows appended by someone else during compaction are fine', async () => {
  const extra = encodeWrite({ key: 'new', value: 1, seq: 50 }).rows.map(toUri);
  const p = playlist({ onRemove: (x) => x.uris.push(...extra.splice(0)) });
  const db = new SpoDB(p);
  await db.put('k', 1); await db.put('k', 2); await db.put('k', 3);
  assert.equal(await db.compact(quick()), 2);
  assert.deepEqual(db.scan(), [['k', 3], ['new', 1]]);
});

test('double-pasted rows are garbage; a write that may still be arriving is not', () => {
  const live = encodeWrite({ key: 'k', value: 'v'.repeat(300), seq: 3 }).rows;
  assert.deepEqual(replay([...live, ...live]).garbage, { superseded: [0, 1], markers: [] });
  const partial = (seq) => encodeWrite({ key: 'p', value: 'v'.repeat(300), seq }).rows.slice(1);
  assert.deepEqual(replay([...live, ...partial(4)]).garbage.superseded, []);
  assert.deepEqual(replay([...live, ...partial(2)]).garbage.superseded, [2]);
});

test('the API layer reads one consistent version and sends positions with it', async () => {
  const calls = [];
  const snaps = ['s1', 's2', 's2', 's2'];
  const api = async (url, options) => {
    calls.push([options.method ?? 'GET', url, options.body, options.headers.Authorization]);
    const body = url.includes('/items') ? { items: [{ item: null }, { item: { uri: SONG } }], next: null } : { snapshot_id: snaps.shift() };
    return { ok: true, json: async () => body };
  };
  const v = await fetchVersion('t', 'pl', api);
  assert.deepEqual(v, { uris: [null, SONG], rows: [], snapshot: 's2' });
  await removePositions('t', 'pl', [0, 4], 's2', api);
  assert.deepEqual(calls.at(-1), ['DELETE', 'https://api.spotify.com/v1/playlists/pl/items', '{"positions":[0,4],"snapshot_id":"s2"}', 'Bearer t']);
});

test('the shell removes nothing without "yes"', async () => {
  const p = playlist();
  const db = new SpoDB(p);
  const out = [];
  await db.put('k', 1); await db.put('k', 2);
  await execute(db, 'compact', (s) => out.push(s), quick());
  assert.match(out.at(-1), /1 dead row.*compact yes/);
  assert.equal(p.requests.length, 0);
  await execute(db, 'compact yes', (s) => out.push(s), quick());
  assert.equal(out.at(-1), 'Removed 1 row(s)');
});

test('an update takes its old copy out, and leaves everything else', async () => {
  const p = playlist(), db = new SpoDB(p), out = [], saved = [];
  const update = (html) => publish(db, [['/index.html', Buffer.from(html)]]);
  const tidy = (list = saved) => removeOld(db, { id: 'x', log: (s) => out.push(s), ...quick(list) });
  await db.put('app:one', { name: 'One' });
  p.uris.unshift(SONG);
  await update('<p>old');
  await tidy();
  assert.deepEqual([out, p.requests], [[], []], 'nothing to do the first time');

  const before = p.uris.length;
  await update('<p>new');
  await tidy();
  assert.equal(p.uris.length, before);
  assert.equal(p.uris[0], SONG);
  assert.deepEqual(db.scan().map(([key]) => key), ['app:one', 'site:/index.html']);
  assert.equal(db.stats().deadRows, 0);
  assert.equal(saved[0].length, before + 1, 'the backup has both copies');
  assert.equal(out.at(-1), 'Removed 1 old song.');
});

test('trouble while removing old copies does not undo or fail the update', async () => {
  const p = playlist({ onRemove: () => { throw new Error('Spotify API 500'); } }), db = new SpoDB(p), out = [];
  await db.put('k', 1); await db.put('k', 2);
  await removeOld(db, { id: 'x', log: (s) => out.push(s), ...quick() });
  assert.match(out.at(-1), /new version is in the playlist.*Spotify API 500/);
  assert.equal(db.get('k'), 2);
});

test('restore adds only what is missing, whatever way spaces are written', async () => {
  const p = playlist();
  const append = p.append, pasted = [];
  p.append = (rows, landed) => { pasted.push(rows); return append(rows, landed); };
  p.uris.push(SONG);
  const db = new SpoDB(p);
  await db.put('a key', 'one two'); await db.put('b', 1); await db.put('b', 2);
  const before = db.scan(), saved = [];
  await db.compact(quick(saved));
  await db.delete('a key'); await db.delete('b'); await db.compact(quick());
  assert.deepEqual([p.uris, db.scan()], [[SONG], []]);
  const backup = saved[0].map((u) => u.replaceAll('%20', '+'));
  pasted.length = 0;
  assert.equal(await db.restore(backup), 3);
  assert.ok(!pasted[0].includes(SONG));
  assert.deepEqual(db.scan(), before);
  assert.equal(await db.restore(backup), 0);
  assert.equal(pasted.length, 1);
  await assert.rejects(db.restore(['rm -rf']), /Not a playlist item/);
});
