import assert from 'node:assert/strict';
import test from 'node:test';
import { SpoDB, intoPastes } from './db.mjs';
import { FIELD_BYTES, chunk, encodeWrite, replay } from './log.mjs';
import { autoPaste, pasteWriter } from './paste.mjs';
import { execute } from './shell.mjs';
import { parseLocal, parseRows, toUri } from './uri.mjs';

/** Cuts text at 200 bytes without splitting a character, as Spotify was measured to. */
const cut = (s) => chunk(s, 200)[0];
const store = (r) => parseLocal(toUri({ ...r, artist: cut(r.artist), album: cut(r.album), title: cut(r.title) }));

function fakePlaylist() {
  const rows = [];
  return { rows, read: async () => [...rows], append: async (more, landed) => { rows.push(...more.map(store)); return landed(); } };
}

test('values of every JSON type survive, across instances', async () => {
  const list = fakePlaylist();
  const db = new SpoDB(list);
  const values = { a: 1, b: '', c: null, d: false, e: [1, { x: 'Zażółć 🎵' }], f: ' a\n\tb ', g: 'ż'.repeat(3000), h: '👩‍💻'.repeat(300), i: '\ud800' };
  for (const [k, v] of Object.entries(values)) await db.put(k, v);
  const other = await new SpoDB(list).refresh();
  for (const [k, v] of Object.entries(values)) assert.deepEqual(other.get(k), v, k);
  assert.ok(list.rows.every((r) => [r.artist, r.album, r.title].every((f) => Buffer.byteLength(f) <= FIELD_BYTES)));
});

test('overwrite, delete, scan and stats', async () => {
  const db = new SpoDB(fakePlaylist());
  await db.put('user:2', 'b'); await db.put('user:1', 'a'); await db.put('x', 1); await db.put('x', 2);
  assert.equal(db.get('x'), 2);
  assert.deepEqual(db.scan('user:'), [['user:1', 'a'], ['user:2', 'b']]);
  assert.equal(await db.delete('x'), true);
  assert.equal(await db.delete('x'), false);
  assert.equal(db.get('x'), undefined);
  assert.deepEqual(db.stats(), { keys: 2, rows: 5, liveRows: 2, deadRows: 3, brokenWrites: 0 });
});

test('a partial or damaged write leaves the old value in place', () => {
  const old = encodeWrite({ key: 'k', value: 'old', seq: 0 }).rows;
  const next = encodeWrite({ key: 'k', value: 'n'.repeat(500), seq: 1 }).rows;
  const damaged = next.map((r, i) => (i === 1 ? { ...r, title: r.title.slice(0, -1) } : r));
  for (const bad of [next.slice(1), damaged]) {
    const s = replay([...old, ...bad]);
    assert.equal(s.data.get('k'), 'old');
    assert.equal(s.stats.brokenWrites, 1);
    assert.equal(s.maxSeq, 1);
  }
  assert.equal(replay([...old, ...next]).data.get('k'), 'n'.repeat(500));
});

test('reordered and double-pasted rows do not matter; ties go to the later row', () => {
  const a = encodeWrite({ key: 'k', value: 'a'.repeat(500), seq: 0 }).rows;
  const b = encodeWrite({ key: 'k', value: 'b'.repeat(500), seq: 1 }).rows;
  assert.equal(replay([...b, ...a, ...a].reverse()).data.get('k')[0], 'b');
  const c = encodeWrite({ key: 'k', value: 'c', seq: 1 }).rows;
  assert.equal(replay([...b, ...c]).data.get('k'), 'c');
});

/** The same rows the way they were written before chunks counted from 1. */
const oldRows = (rows) => rows.map((r) => ({ ...r, album: r.album.replace('spodb2', 'spodb1').replace(/ (\d+)\//, (_, n) => ` ${n - 1}/`) }));

test('chunks count from 1, and rows that count from 0 still work', () => {
  const value = 'abc'.repeat(200);
  const { rows } = encodeWrite({ key: 'k', value, seq: 4 });
  assert.deepEqual(rows.map((r) => r.album.split(' ')[3]), ['1/4', '2/4', '3/4', '4/4']);
  const old = oldRows(rows);
  assert.deepEqual(old.map((r) => r.album.split(' ')[3]), ['0/4', '1/4', '2/4', '3/4']);
  assert.equal(replay(old).data.get('k'), value);
  assert.equal(replay(old.slice(1)).stats.brokenWrites, 1);
  assert.equal(replay(rows.slice(0, -1)).stats.brokenWrites, 1);

  // An update in the new format replaces the old one, and the old rows can go.
  const both = replay([...old, ...encodeWrite({ key: 'k', value: 'new', seq: 5 }).rows]);
  assert.equal(both.data.get('k'), 'new');
  assert.deepEqual(both.garbage.superseded, [0, 1, 2, 3]);

  const zero = { ...rows[0], album: rows[0].album.replace(' 1/', ' 0/') };
  assert.equal(replay([zero, ...rows.slice(1)]).data.size, 0);
  assert.equal(replay([zero, ...rows]).data.get('k'), value);
});

test('foreign rows are ignored', () => {
  const rows = [
    { artist: 'spodb-zi5m-00', album: 'spodb-probe', title: 'hello', duration: 100 },
    parseLocal('spotify:local:a:b:c'),
    { artist: 'k', album: 'spodb1 p 00000000 0/0 00000000', title: 'x', duration: 1 },
  ];
  assert.equal(replay(rows).data.size, 0);
});

test('bad input is refused before anything is written', async () => {
  const list = fakePlaylist();
  const db = new SpoDB(list);
  for (const key of ['', 'ż'.repeat(101), 'a\nb', '\ud800']) await assert.rejects(db.put(key, 1), /[Kk]ey/);
  await assert.rejects(db.put('k', undefined), /undefined/);
  await assert.rejects(db.put('k', 'x'.repeat(1_000_000)), /limit is 5000/);
  assert.equal(list.rows.length, 0);
});

test('concurrent puts are queued, and one failure does not block the next', async () => {
  const list = fakePlaylist();
  const db = new SpoDB(list);
  const out = await Promise.allSettled([db.put('a', 1), db.put('', 1), db.put('b', 2)]);
  assert.deepEqual(out.map((o) => o.status), ['fulfilled', 'rejected', 'fulfilled']);
  assert.deepEqual(list.rows.map((r) => r.duration), [0, 1]);
});

test('paste writer: automatic, manual fallback, and honest failure', async () => {
  const setup = (paste, lateBy = 0) => {
    const list = fakePlaylist();
    let text = '', reads = 0;
    const logs = [];
    const drop = () => list.rows.push(...parseRows(text));
    const writer = pasteWriter({
      id: 'pl', log: (m) => logs.push(m), interval: 1, autoTimeout: 5, manualTimeout: 40,
      clip: { write: (t) => { text = t; } }, paste: () => paste(drop),
    });
    const db = new SpoDB({ read: async () => { if (lateBy && ++reads === lateBy) drop(); return [...list.rows]; }, append: writer });
    return { db, logs };
  };
  const auto = setup((drop) => { drop(); return 'sent'; });
  await auto.db.put('k', 'v'.repeat(900));
  assert.equal(auto.db.get('k').length, 900);
  assert.equal(auto.logs.length, 0);

  const byHand = setup(() => 'not-focused', 3);
  await byHand.db.put('k', 1);
  assert.equal(byHand.db.get('k'), 1);
  assert.match(byHand.logs.join(), /not-focused.*Ctrl\+V/s);

  await assert.rejects(setup(() => 'sent').db.put('k', 1), /not confirmed/);
});

test('shell commands', async () => {
  const db = new SpoDB(fakePlaylist());
  const out = [];
  const run = (line) => execute(db, line, (s) => out.push(s));
  await run('put user:1 {"name": "Ala"}');
  await run('put note plain words here');
  await run('get user:1');
  assert.deepEqual(JSON.parse(out.at(-1)), { name: 'Ala' });
  await run('get note');
  assert.equal(out.at(-1), '"plain words here"');
  await run('del note'); await run('get note');
  assert.equal(out.at(-1), '(not found)');
  assert.equal(await run('exit'), false);
});

test('auto-paste sends nothing when the app is not there', { skip: process.platform !== 'win32' }, () => {
  assert.equal(autoPaste('abc', { processName: 'NoSuchApp_spodb', open: false }), 'not-running');
  assert.throws(() => autoPaste("x'; bad"), /Unexpected/);
});

test('writeMany puts as many writes in a paste as Spotify takes', async () => {
  const list = fakePlaylist();
  const append = list.append, pastes = [];
  list.append = (rows, landed) => { pastes.push(rows.length); return append(rows, landed); };
  const db = new SpoDB(list);
  await db.put('old', 1);
  const big = 'x'.repeat(599 * 200);
  await db.writeMany([{ key: 'a', value: 1 }, { key: 'b', value: big }, { key: 'c', value: big }, { key: 'old' }]);
  assert.equal(pastes.reduce((a, b) => a + b), 1 + 1 + 600 + 600 + 1);
  assert.ok(pastes.length > 4 && pastes.length < 9, `${pastes}`);
  assert.deepEqual([db.get('a'), db.get('b') === big, db.get('c') === big, db.has('old')], [1, true, true, false]);
  const before = pastes.length;
  await db.writeMany([]);
  assert.equal(pastes.length, before);
});

test('big writes are pasted in parts, and stop at the first one that is lost', async () => {
  const small = ['a'.repeat(39), 'b'.repeat(39)], big = Array.from({ length: 5 }, () => 'c'.repeat(39));
  assert.deepEqual(intoPastes([small, small, big], 100).map((p) => p.length), [2, 2, 2, 2, 1]);
  assert.deepEqual(intoPastes([], 100), []);

  // Like Spotify, this drops what is too big without a word.
  const list = fakePlaylist(), logs = [];
  let clip = '', lose = 0, pastes = 0, reads = 0, counts = 0;
  const paste = () => { if (clip.length <= 125_000 && ++pastes !== lose) list.rows.push(...parseRows(clip)); return 'sent'; };
  const append = pasteWriter({ id: 'pl', log: (m) => logs.push(m), interval: 1, autoTimeout: 1, manualTimeout: 1, clip: { write: (t) => { clip = t; } }, paste });
  const db = new SpoDB({ append, read: async () => { reads++; return [...list.rows]; }, count: async () => { counts++; return list.rows.length; } });
  const value = 'abc%'.repeat(50_000);
  await db.put('k', value);
  assert.equal(db.get('k'), value);
  assert.ok(pastes >= 3, `${pastes} pastes`);
  assert.deepEqual(logs, Array.from({ length: pastes }, (_, i) => `Pasting part ${i + 1} of ${pastes}`));
  assert.equal(reads, 2, 'the whole playlist is only read before and after');
  assert.equal(counts, 2 * (pastes - 1));
});
