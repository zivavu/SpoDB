import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { SpoDB } from './db.mjs';
import { approve, createHub, fileQueue, listApps, listWaiting, onlyApp, outside, packPage, publishFront, readApp, remember, review } from './hub.mjs';
import { memoryStore } from './site.mjs';
import { fetchPlaylist } from './spotify.mjs';
import { parseLocal } from './uri.mjs';

const HTML = '<!DOCTYPE html><title>Żółw 🐢</title><script>1 < 2</script>';
/** Tell apart the front page from the playlist and the hub's own copy. */
const STORED = 'So are <a id="front">this page</a>', OWN = 'So is<span id="front"></span> <a id="list">the list of apps</a>.';
const LINK = (id) => `https://open.spotify.com/playlist/${id}?si=abc`;

/** A hub over in-memory playlists. `paste` puts packed songs in one. */
async function world(options = {}) {
  const hub = new SpoDB(memoryStore()), playlists = new Map(), sent = [], w = { hub, sent, reads: 0, time: 0, openHub: async () => hub };
  w.paste = (id, text) => playlists.set(id, text.split('\n').map(parseLocal));
  w.open = async (id) => {
    w.reads++;
    if (w.fail) throw w.fail;
    if (!playlists.has(id)) throw Object.assign(new Error('no'), { status: 404 });
    return new SpoDB({ read: async () => playlists.get(id) }).refresh();
  };
  const server = createServer(createHub({
    openHub: () => w.openHub(), openApp: w.open, now: () => w.time,
    queue: { waiting: () => sent, send: async (app) => sent.push(app) }, ...options,
  }));
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  w.get = (path) => fetch(base + path);
  w.post = (path, body, headers = { origin: base }) => fetch(base + path, { method: 'POST', body: typeof body === 'string' ? body : JSON.stringify(body), headers });
  w.close = () => { server.close(); server.closeAllConnections(); };
  return w;
}
const run = (name, fn, options) => test(name, async () => { const w = await world(options); try { await fn(w); } finally { w.close(); } });

run('a page goes from HTML to songs to an approved app', async (w) => {
  const packed = await (await w.post('/api/pack', HTML)).json();
  assert.equal(packed.text.split('\n').length, packed.songs);
  w.paste('one', packed.text);
  const reply = await w.post('/api/submit', { link: LINK('one'), name: ' My\n<app> ', by: 'Ala' });
  assert.deepEqual([reply.status, await reply.json()], [200, { name: 'My <app>', songs: packed.songs }]);
  assert.equal((await w.get('/raw/one')).status, 404, 'hidden until approved');

  await approve(w.hub, w.sent[0]);
  w.time += 61_000;
  assert.deepEqual(await (await w.get('/api/apps')).json(), [{ id: 'one', name: 'My <app>', by: 'Ala', songs: packed.songs }]);
  const raw = await w.get('/raw/one');
  assert.equal(await raw.text(), HTML);
  assert.match(raw.headers.get('content-security-policy'), /^sandbox (?!.*allow-same-origin).*default-src 'none'/);
  const shown = await (await w.get('/app/one')).text();
  assert.ok(shown.includes('My &#60;app&#62;') && !shown.includes('<app>'));
  assert.equal((await w.post('/api/submit', { link: LINK('one'), name: 'Again' })).status, 409);
});

run('waiting apps are counted for everyone but named only for the owner', async (w) => {
  const count = async () => (await (await w.get('/api/waiting')).text());
  assert.equal(await count(), '{"waiting":0}');
  assert.equal(listWaiting(w.sent), 'Nothing is waiting for review.');
  w.time = Date.UTC(2026, 0, 2, 12);
  w.paste('one', (await packPage(HTML)).text);
  await w.post('/api/submit', { link: LINK('one'), name: 'Rude name', by: 'Ala' });
  assert.equal(await count(), '{"waiting":1}');
  const list = listWaiting([...w.sent, { id: 'old', name: 'B', by: '', songs: 1 }]);
  assert.match(list, /^2 apps are waiting for review\.\n\nRude name by Ala, \d+ songs?\n  sent      2 Jan 2026.*\n  playlist  https:\/\/open\.spotify\.com\/playlist\/one\n  review    node src\/hub\.mjs review "https:\/\/open\.spotify\.com\/playlist\/one"\n\nB, 1 song\n  playlist /);
  assert.match(list, /\n\nTo review all of them: node src\/hub\.mjs review$/);
  assert.deepEqual(onlyApp([{ id: 'one' }, { id: 'two' }], LINK('two')), [{ id: 'two' }]);
  assert.throws(() => onlyApp([{ id: 'one' }], LINK('two')), /No app in that playlist/);
});

run('an app that changed after approval is not shown', async (w) => {
  w.paste('one', (await packPage(HTML)).text);
  await approve(w.hub, { ...(await readApp('one', w.open)), name: 'A', by: '' });
  assert.equal((await w.get('/raw/one')).status, 200);
  w.paste('one', (await packPage(`${HTML}<p>new`)).text);
  assert.equal((await w.get('/raw/one')).status, 200, 'the approved copy, for a minute');
  w.time += 61_000;
  for (const path of ['/raw/one', '/app/one']) assert.equal((await w.get(path)).status, 409);
});

run('sending explains what is wrong', async (w) => {
  const packed = await packPage(`<p>${Array.from({ length: 900 }, (_, i) => (i * 7919 % 9973).toString(36)).join(' ')}`);
  w.paste('half', packed.text.split('\n').slice(1).join('\n'));
  w.paste('empty', 'spotify:local:a:b:c:1');
  const send = async (input) => { const r = await w.post('/api/submit', { name: 'A', ...input }); return [r.status, (await r.json()).error]; };
  for (const [input, status, words] of [
    [{ link: 'nope' }, 400, /playlist link/], [{ link: LINK('half'), name: ' ' }, 400, /name/], [{ link: LINK('half'), name: 'x'.repeat(61) }, 400, /60/],
    [{ link: LINK('half') }, 422, /missing/], [{ link: LINK('empty') }, 422, /no app/], [{ link: LINK('gone') }, 404, /public/],
  ]) {
    const [got, error] = await send(input);
    assert.equal(got, status, error);
    assert.match(error, words);
  }
  assert.equal(w.sent.length, 0);
  assert.equal((await w.post('/api/submit', 'null')).status, 400);
  for (let i = 0; i < 10; i++) await send({ link: LINK('gone') });
  const reads = w.reads;
  assert.equal((await send({ link: LINK('gone') }))[0], 429);
  assert.equal(w.reads, reads, 'a blocked sender costs no Spotify requests');
});

run('packing refuses what cannot fit, and other sites cannot use the forms', async (w) => {
  assert.equal((await w.post('/api/pack', 'just text')).status, 400);
  const noise = Array.from({ length: 60_000 }, () => Math.random().toString(36).slice(2, 8)).join('');
  assert.match((await (await w.post('/api/pack', `<p>${noise}`)).json()).error, /limit is 999/);
  for (const headers of [{ origin: 'https://evil.example' }, { origin: 'null' }]) {
    for (const path of ['pack', 'submit', 'preview']) assert.equal((await w.post(`/api/${path}`, HTML, headers)).status, 403);
  }
  assert.equal((await w.post('/api/preview', HTML, {})).status, 403);
  const preview = await w.post('/api/preview', `html=${HTML}`);
  assert.equal(await preview.text(), HTML);
  assert.match(preview.headers.get('content-security-policy'), /^sandbox /);
});

run('a website link brings back its page', async (w) => {
  assert.deepEqual(await (await w.post('/api/grab', 'site.example')).json(), { html: '<p>site.example', missing: [], url: 'x' });
  assert.equal((await w.post('/api/grab', 'big')).status, 422);
  assert.equal((await w.post('/api/grab', 'site.example', { origin: 'https://evil.example' })).status, 403);
  for (let i = 0; i < 18; i++) await w.post('/api/grab', 'x');
  assert.equal((await w.post('/api/grab', 'x')).status, 429);
}, { grab: async (a) => ({ html: a === 'big' ? 'x'.repeat(2 ** 21 + 1) : `<p>${a}`, missing: [], url: 'x' }) });

run('the reader is there even when Spotify is not', async (w) => {
  w.fail = new Error('down');
  const reply = await w.get('/reader'), html = await reply.text();
  assert.equal(reply.status, 200);
  assert.ok(html.includes('<title>SpoDB Reader</title>') && html.includes('http-equiv="Content-Security-Policy"'));
  assert.equal(reply.headers.get('content-security-policy'), "frame-ancestors 'none'");
});

run('links to the hub and its apps have a preview with a picture', async (w) => {
  const packed = await (await w.post('/api/pack', HTML)).json();
  w.paste('one', packed.text);
  await approve(w.hub, { ...(await readApp('one', w.open)), name: '"><b>A', by: '' });
  for (const [path, title] of [['/', 'SpoDB Hub: apps made of songs'], ['/app/one', '&#34;&#62;&#60;b&#62;A']]) {
    const html = await (await w.get(path)).text();
    assert.ok(html.includes(`<meta property="og:title" content="${title}">`), path);
    assert.match(html, /<meta property="og:image" content="https:\/\/127\.0\.0\.1:\d+\/card\.png">/);
    assert.ok(!html.includes('{{'), path);
  }
  const picture = await w.get('/card.png');
  assert.deepEqual([picture.status, picture.headers.get('content-type')], [200, 'image/png']);
  assert.equal(Buffer.from(await picture.arrayBuffer()).subarray(1, 4).toString(), 'PNG');
});

run('the front page comes from the playlist, or from the hub when that fails', async (w) => {
  const front = async () => (await w.get('/')).text();
  const own = await front();
  assert.ok(own.includes(OWN) && !own.includes(STORED));

  await approve(w.hub, { id: 'one', version: 'x', songs: 1, name: 'A', by: '' });
  assert.equal(await publishFront(w.hub), true);
  assert.equal(await publishFront(w.hub), false);
  w.time += 61_000;
  const reply = await w.get('/'), html = await reply.text();
  assert.ok(html.includes(STORED));
  const nonce = reply.headers.get('content-security-policy').match(/'nonce-([^']+)'/)[1];
  assert.ok(html.includes(`<script nonce="${nonce}">`) && !html.includes('<script>'));
  assert.equal((await (await w.get('/api/apps')).json()).length, 1, 'the apps are still listed');

  // The last copy stays while Spotify is down or slow.
  for (const trouble of [async () => { throw new Error('down'); }, () => new Promise(() => {})]) {
    w.openHub = trouble;
    w.time += 61_000;
    assert.ok((await front()).includes(STORED));
  }
}, { patience: 50 });

run('a hub that never reached Spotify still opens', async (w) => {
  w.openHub = () => new Promise(() => {});
  assert.ok((await (await w.get('/')).text()).includes(OWN));
}, { patience: 50 });

run('a damaged front page does not hide the apps', async (w) => {
  await approve(w.hub, { id: 'one', version: 'x', songs: 1, name: 'A', by: '' });
  await w.hub.put('site:/index.html', { br: 'AAAA' });
  assert.ok((await (await w.get('/')).text()).includes(OWN));
  assert.equal((await (await w.get('/api/apps')).json()).length, 1);
});

run('Spotify trouble shows the last copy, then an error, and is not hammered', async (w) => {
  w.paste('one', (await packPage(HTML)).text);
  await approve(w.hub, { ...(await readApp('one', w.open)), name: 'A', by: '' });
  await approve(w.hub, { id: 'two', version: 'x', songs: 1, name: 'B', by: '' });
  await w.get('/raw/one');
  w.fail = Object.assign(new Error('slow down'), { status: 429, retryAfter: 30 });
  w.time += 61_000;
  assert.equal((await w.get('/raw/one')).status, 200);
  const reads = w.reads, error = await w.get('/raw/two');
  assert.deepEqual([error.status, error.headers.get('retry-after'), w.reads], [503, '30', reads]);
});

test('visits at the same time share one read', async () => {
  let reads = 0;
  const get = remember(async () => { reads++; await new Promise((r) => setTimeout(r, 5)); return reads; });
  assert.deepEqual(await Promise.all([get('a'), get('a')]), [1, 1]);
  assert.equal(await get('a', { fresh: true }), 2);
});

run('a review shows each app and stores only the approved ones', async (w) => {
  const text = (await packPage(HTML)).text, queue = { settled: [], settle(e) { this.settled.push(e.id); }, waiting: () => w.sent };
  for (const id of ['yes', 'no', 'later', 'changed', 'gone']) {
    w.paste(id, text);
    w.sent.push({ id, name: id, by: '', version: (await readApp(id, w.open)).version, songs: 1 });
  }
  w.paste('changed', (await packPage(`${HTML}<p>new`)).text);
  w.sent[4].id = 'deleted';
  const replies = ['y', 'n', ''], lines = [];
  const ask = async () => {
    const shown = await fetch(lines.at(-1).match(/http:\/\/127\S+/)[0]);
    assert.equal(await shown.text(), HTML);
    assert.match(shown.headers.get('content-security-policy'), /^sandbox /);
    return replies.shift();
  };
  await review({ db: w.hub, openOther: w.open, queue, ask, log: (l) => lines.push(l) });
  assert.deepEqual(listApps(w.hub).map((a) => a.id), ['yes']);
  assert.deepEqual([queue.settled, replies], [['yes', 'no', 'changed'], []]);
});

test('the author hears about everything the hub will not load', () => {
  const { loads, blocked } = outside(`<!-- <img src="no.png"> -->
    <link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=A"><link rel=icon href=x.ico><link rel="modulepreload" href="/a.js">
    <script type="module" src="https://esm.sh/three@0.170.0"></script><script>document.write('<img src="made-up.png">')</script>
    <script src='https://evil.example/x.js'></script><SCRIPT SRC=//unpkg.com/a></SCRIPT><script src="https://esm.sh.evil.example/x"></script>
    <img alt="a > b" src="http://a.example/a.png"><img src=https://a.example/b.png><img src="data:image/gif;base64,x"><iframe src="https://a.example"></iframe><a href="page.html">x</a>`);
  assert.deepEqual(loads, ['https://fonts.googleapis.com/css2?family=A', 'https://esm.sh/three@0.170.0', 'https://a.example/b.png']);
  assert.deepEqual(blocked, ['/a.js', 'https://evil.example/x.js', '//unpkg.com/a', 'https://esm.sh.evil.example/x', 'http://a.example/a.png', 'https://a.example']);
});

test('the queue keeps the newest undecided version of each app', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hub-'));
  try {
    const q = fileQueue(join(dir, 'q')), versions = () => q.waiting().map((a) => a.id + a.version);
    assert.deepEqual(versions(), []);
    for (const [id, version] of [['a', 1], ['b', 1], ['a', 2]]) q.send({ id, version });
    q.settle({ id: 'a', version: 1 });
    assert.deepEqual(versions(), ['a2', 'b1']);
    q.settle({ id: 'a', version: 2 });
    assert.deepEqual(versions(), ['b1']);
  } finally { rmSync(dir, { recursive: true }); }
});

test('reading gives up early on a huge playlist', async () => {
  let pages = 0;
  const api = async () => { pages++; return { ok: true, json: async () => ({ total: 9000, items: [], next: 'https://api.spotify.com/x' }) }; };
  await assert.rejects(fetchPlaylist('t', 'x', api, 2000), (e) => e.tooLong);
  assert.equal(pages, 1);
});
