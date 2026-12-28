import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { brotliDecompressSync } from 'node:zlib';
import { SpoDB } from './db.mjs';
import { liveReader, loadSite, memoryStore, publish, readFolder, respond } from './site.mjs';

const FILES = [
  ['/index.html', Buffer.from('<h1>Zażółć 🎵</h1>')], ['/about.html', Buffer.from('about')],
  ['/docs/index.html', Buffer.from('docs')], ['/404.html', Buffer.from('lost')],
  ['/dot.png', Buffer.from(Array.from({ length: 3000 }, (_, i) => (i * i * 31) % 251))],
];

/** Raw requests: fetch would tidy up odd paths and hide encodings. */
async function serve(site, run) {
  const read = typeof site === 'function' ? site : async () => ({ site });
  const server = createServer((req, res) => respond(read, req, res));
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const get = (path, { method = 'GET', headers = {} } = {}) => new Promise((resolve, reject) => {
    request({ port: server.address().port, host: '127.0.0.1', path, method, headers }, (res) => {
      const parts = [];
      res.on('data', (d) => parts.push(d)).on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(parts) }));
    }).on('error', reject).end();
  });
  try { await run(get); } finally { server.close(); }
}

test('publish stores every byte, then only what changed', async () => {
  const db = new SpoDB(memoryStore());
  const first = await publish(db, FILES);
  assert.equal(first.updated.length, 5);
  assert.equal(first.rows, db.stats().liveRows);
  const site = loadSite(db);
  for (const [path, bytes] of FILES) assert.deepEqual(site.get(path).bytes(), bytes, path);
  assert.deepEqual(await publish(db, FILES), { updated: [], removed: [], rows: 0 });

  await db.put('unrelated', 1);
  const next = await publish(db, [['/index.html', Buffer.from('new')], ...FILES.slice(1, -1)]);
  assert.deepEqual([next.updated, next.removed], [['/index.html'], ['/dot.png']]);
  assert.equal(db.get('unrelated'), 1);
  await assert.rejects(publish(db, FILES.slice(1)), /index\.html/);
});

test('publishing again replaces songs that count from 0, once', async () => {
  const store = memoryStore(), old = memoryStore();
  await publish(new SpoDB(store), FILES);
  const before = (await store.read()).map((r) => ({ ...r, album: r.album.replace('spodb2', 'spodb1').replace(/ (\d+)\//, (_, n) => ` ${n - 1}/`) }));
  await old.append(before, () => true);
  const db = new SpoDB(old);
  assert.equal((await publish(db, FILES)).updated.length, FILES.length);
  assert.deepEqual(await publish(db, FILES), { updated: [], removed: [], rows: 0 });
  for (const [path, bytes] of FILES) assert.deepEqual(loadSite(db).get(path).bytes(), bytes, path);
  assert.equal(db.garbage(), before.length, 'the old songs can go');
});

test('serves files, folders, clean URLs, errors and caching', async () => {
  const db = new SpoDB(memoryStore());
  await publish(db, FILES);
  await serve(loadSite(db), async (get) => {
    const home = await get('/');
    assert.equal(home.status, 200);
    assert.equal(home.headers['content-type'], 'text/html; charset=utf-8');
    assert.equal(home.body.toString(), '<h1>Zażółć 🎵</h1>');
    const packed = await get('/?x=1', { headers: { 'accept-encoding': 'gzip, br' } });
    assert.equal(packed.headers['content-encoding'], 'br');
    assert.deepEqual(brotliDecompressSync(packed.body), home.body);
    assert.equal((await get('/', { headers: { 'if-none-match': home.headers.etag } })).status, 304);
    assert.equal((await get('/about')).body.toString(), 'about');
    assert.equal((await get('/docs/')).body.toString(), 'docs');
    assert.equal((await get('/docs')).headers.location, '/docs/');
    assert.deepEqual((await get('/dot.png')).body, FILES[4][1]);
    const lost = await get('/../../package.json');
    assert.deepEqual([lost.status, lost.body.toString()], [404, 'lost']);
    const head = await get('/', { method: 'HEAD' });
    assert.deepEqual([head.status, head.body.length, head.headers['content-length']], [200, 0, String(home.body.length)]);
    assert.equal((await get('/', { method: 'POST' })).status, 405);
    assert.equal((await get('/%E0%A4%A')).status, 400);
  });
});

test('folder redirects cannot leave the site', async () => {
  const db = new SpoDB(memoryStore());
  await publish(db, [...FILES, ['//evil.com/index.html', Buffer.from('x')]]);
  await serve(loadSite(db), async (get) => {
    const { headers } = await get('//evil.com');
    assert.ok(!headers.location?.startsWith('//'));
  });
});

test('a page can list the rows it is stored in', async () => {
  const db = new SpoDB(memoryStore());
  await publish(db, FILES);
  await serve(loadSite(db), async (get) => {
    const info = JSON.parse((await get('/_spodb.json?path=/dot.png')).body);
    assert.equal(info.bytes, 3000);
    assert.equal(info.tracks.length, db.rows('site:/dot.png').length);
    assert.ok('br' in JSON.parse(info.tracks.map((t) => t.title).join('')));
    assert.equal((await get('/_spodb.json?path=/nope')).status, 404);
  });
});

test('folders are read recursively without dotfiles', () => {
  const dir = mkdtempSync(join(tmpdir(), 'spodb-site-'));
  try {
    mkdirSync(join(dir, 'a')); mkdirSync(join(dir, '.git'));
    for (const f of ['index.html', 'a/b.css', '.env', '.git/config']) writeFileSync(join(dir, f), f);
    assert.deepEqual(readFolder(dir).map(([p]) => p).sort(), ['/a/b.css', '/index.html']);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('every request reads the playlist, and changes show at once', async () => {
  const db = new SpoDB(memoryStore());
  await publish(db, FILES);
  let reads = 0;
  const logs = [];
  await serve(liveReader(async () => { reads++; return db.refresh(); }, (m) => logs.push(m)), async (get) => {
    const first = await get('/');
    assert.match(first.headers['server-timing'], /^spotify;dur=\d+$/);
    await get('/');
    assert.equal(reads, 2);
    await publish(db, [['/index.html', Buffer.from('fresh')]]);
    assert.equal((await get('/')).body.toString(), 'fresh');
    await get('/', { method: 'POST' });
    assert.equal(reads, 3);
  });
  assert.match(logs[0], /Read from Spotify in \d+ ms/);
});

test('requests at the same moment share one read, later ones do not', async () => {
  let reads = 0, finish;
  const read = liveReader(() => { reads++; return new Promise((r) => { finish = () => r(new SpoDB(memoryStore())); }); }, () => {});
  const both = [read(), read()];
  finish();
  await Promise.all(both);
  assert.equal(reads, 1);
  const next = read();
  finish();
  await next;
  assert.equal(reads, 2);
});

test('a rate limit gives 503 and leaves Spotify alone until it is over', async () => {
  let reads = 0;
  const open = async () => { reads++; throw Object.assign(new Error('Spotify API 429'), { status: 429, retryAfter: 30 }); };
  await serve(liveReader(open, () => {}), async (get) => {
    for (let i = 0; i < 3; i++) {
      const r = await get('/');
      assert.equal(r.status, 503);
      assert.ok(Number(r.headers['retry-after']) >= 29);
      assert.match(r.body.toString(), /Spotify isn't answering/);
    }
  });
  assert.equal(reads, 1);
});

test('a damaged file gives an error page, not a crash', async () => {
  const db = new SpoDB(memoryStore());
  await publish(db, FILES);
  await db.put('site:/bad.html', { br: 'bm90IGJyb3RsaQ==' });
  await serve(loadSite(db), async (get) => {
    assert.equal((await get('/bad.html')).status, 500);
    assert.equal((await get('/')).status, 200);
  });
});

test('short text files are stored readable, longer ones packed', async () => {
  const db = new SpoDB(memoryStore());
  const files = [['/index.html', Buffer.from('x')], ['/song/a.txt', Buffer.from('C4 "E4" G4 ż')], ['/song/long.txt', Buffer.from('C4 '.repeat(200))], ['/bytes.txt', Buffer.from([0xff, 0xfe])]];
  await publish(db, files);
  assert.deepEqual(db.rows('site:/song/a.txt').map((r) => r.title), [JSON.stringify('C4 "E4" G4 ż')]);
  assert.ok(db.get('site:/song/long.txt').br);
  assert.deepEqual((await publish(db, files)).updated, []);
  await serve(loadSite(db), async (get) => {
    for (const [path, bytes] of files.slice(1)) {
      for (const headers of [{}, { 'accept-encoding': 'br' }]) {
        const r = await get(path, { headers });
        assert.deepEqual(r.headers['content-encoding'] ? brotliDecompressSync(r.body) : r.body, bytes, path);
      }
    }
  });
});

test('a page can carry the text files of a folder, from the same read', async () => {
  const db = new SpoDB(memoryStore());
  const page = '<script type="application/json" id="d" data-spodb="/song/"></script>';
  await publish(db, [['/index.html', Buffer.from(page)], ['/song/a.txt', Buffer.from("</script> $& $'")], ['/other.txt', Buffer.from('no')]]);
  let reads = 0;
  const read = liveReader(async () => { reads++; return db; }, () => {}, 'https://open.spotify.com/playlist/x');
  await serve(read, async (get) => {
    const first = await get('/');
    const html = first.body.toString();
    assert.equal(html.match(/<\/script>/g).length, 1);
    const data = JSON.parse(html.slice(html.indexOf('>') + 1, html.lastIndexOf('</script>')));
    assert.deepEqual(data.files.map((f) => [f.path, f.text]), [['/song/a.txt', "</script> $& $'"]]);
    assert.equal(data.page.length, db.rows('site:/index.html').length);
    assert.equal(data.playlist, 'https://open.spotify.com/playlist/x');
    assert.equal(data.songs, db.stats().rows);
    assert.equal(reads, 1);
    assert.deepEqual(brotliDecompressSync((await get('/', { headers: { 'accept-encoding': 'br' } })).body), first.body);
    assert.equal((await get('/', { headers: { 'if-none-match': first.headers.etag } })).status, 304);

    // Changing only a row must still reach visitors who have the page cached.
    await db.put('site:/song/a.txt', 'new');
    assert.equal((await get('/', { headers: { 'if-none-match': first.headers.etag } })).status, 200);
  });
});
