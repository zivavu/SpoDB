import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { brotliDecompressSync } from 'node:zlib';
import { SpoDB } from './db.mjs';
import { loadSite, memoryStore, publish, readFolder, respond, watch } from './site.mjs';

const FILES = [
  ['/index.html', Buffer.from('<h1>Zażółć 🎵</h1>')], ['/about.html', Buffer.from('about')],
  ['/docs/index.html', Buffer.from('docs')], ['/404.html', Buffer.from('lost')],
  ['/dot.png', Buffer.from(Array.from({ length: 3000 }, (_, i) => (i * i * 31) % 251))],
];

/** Raw requests: fetch would tidy up odd paths and hide encodings. */
async function serve(site, run) {
  const server = createServer((req, res) => respond(site, req, res));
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
  for (const [path, bytes] of FILES) assert.deepEqual(site.get(path).bytes, bytes, path);
  assert.deepEqual(await publish(db, FILES), { updated: [], removed: [], rows: 0 });

  await db.put('unrelated', 1);
  const next = await publish(db, [['/index.html', Buffer.from('new')], ...FILES.slice(1, -1)]);
  assert.deepEqual([next.updated, next.removed], [['/index.html'], ['/dot.png']]);
  assert.equal(db.get('unrelated'), 1);
  await assert.rejects(publish(db, FILES.slice(1)), /index\.html/);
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

test('the watcher reloads on change only, and survives outages', async () => {
  const db = new SpoDB(memoryStore());
  await publish(db, FILES);
  let version = 'v1', down = false, checks = 0;
  const updates = [], logs = [];
  const stop = watch({
    db, every: 2, slowest: 4, log: (m) => logs.push(m), update: (s) => updates.push(s.get('/index.html').bytes.toString()),
    snapshot: async () => { checks++; if (down) throw new Error('offline'); return version; },
  });
  const until = async (ok) => { for (let i = 0; i < 400 && !ok(); i++) await new Promise((r) => setTimeout(r, 5)); assert.ok(ok()); };
  await until(() => checks > 4);
  assert.equal(updates.length, 1);
  down = true;
  await until(() => logs.length > 1);
  assert.match(logs[0], /still serving the last copy.*offline/);
  down = false;
  await publish(db, [['/index.html', Buffer.from('v2')]]); version = 'v2';
  await until(() => updates.length === 2);
  stop();
  assert.equal(updates[1], 'v2');
});
