import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { SpoDB } from './db.mjs';
import { createHost } from './host.mjs';
import { approve, listApps, packPage, pickPlaylist, review, visitorOf } from './hub.mjs';
import { remoteHub } from './remote.mjs';
import { memoryStore } from './site.mjs';
import { session } from './spotify.mjs';
import { parseLocal } from './uri.mjs';

const KEY = 'k'.repeat(40);

async function serve(handler) {
  const server = createServer(handler);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return { base: `http://127.0.0.1:${server.address().port}`, close: () => { server.close(); server.closeAllConnections(); } };
}

/** A Spotify that replaces the refresh token at every renewal, like the real one can. */
function spotify() {
  const s = { valid: 'r0', count: 0, playlists: new Map(), time: 1e12 };
  s.renew = async ({ refresh_token: given }) => {
    if (given !== s.valid) throw Object.assign(new Error('invalid_grant'), { ended: true });
    s.valid = `r${++s.count}`;
    return { access: `a${s.count}`, refresh: s.valid, renewAt: s.time + 3_540_000 };
  };
  s.open = (token) => async (id) => {
    await token();
    const rows = s.playlists.get(id);
    if (!rows) throw Object.assign(new Error('no'), { status: 404 });
    return typeof rows.scan === 'function' ? rows : new SpoDB({ read: async () => rows }).refresh();
  };
  return s;
}

test('a hub on a server is signed in, reviewed and restarted from afar', async () => {
  const folder = mkdtempSync(join(tmpdir(), 'spodb-host-')), s = spotify(), db = new SpoDB(memoryStore()), logs = [];
  const host = () => serve(createHost({ key: KEY, folder, renew: s.renew, open: s.open, now: () => s.time, log: (l) => logs.push(l) }));
  s.playlists.set('hubplaylist', db);
  let w = await host();
  try {
    assert.equal((await fetch(`${w.base}/`)).status, 200);
    assert.deepEqual([(await fetch(`${w.base}/api/apps`)).status], [503]);
    let remote = remoteHub(w.base, KEY);
    assert.equal(await remote.daysLeft(), 0);
    await assert.rejects(remote.signIn({ clientId: 'c', playlist: 'hubplaylist', refresh: 'stolen' }), /refused/);
    await remote.signIn({ clientId: 'c', playlist: 'hubplaylist', refresh: 'r0' });
    assert.deepEqual(await (await fetch(`${w.base}/api/apps`)).json(), []);

    const packed = await packPage('<title>Hi</title>');
    s.playlists.set('someoneelse', packed.text.split('\n').map(parseLocal));
    const sent = await fetch(`${w.base}/api/submit`, { method: 'POST', body: JSON.stringify({ link: 'https://open.spotify.com/playlist/someoneelse', name: 'Hi' }) });
    assert.equal(sent.status, 200);

    // Restarted an hour later: the queue and the newest sign-in are still there.
    w.close();
    s.time += 3_600_000;
    w = await host();
    remote = remoteHub(w.base, KEY);
    assert.equal(await remote.daysLeft(), 180);
    assert.equal((await (await fetch(`${w.base}/api/apps`)).json()).length, 1);
    assert.equal(JSON.parse(readFileSync(join(folder, 'signin.json'), 'utf8')).refresh, s.valid);

    await review({ db, openOther: s.open(async () => 'pc'), queue: remote.queue, ask: async () => 'y', log: () => {} });
    assert.deepEqual(await remote.queue.waiting(), []);
    assert.equal(listApps(db).length, 1);
    assert.equal(await (await fetch(`${w.base}/raw/someoneelse`)).text(), '<title>Hi</title>', 'shown at once, without waiting for the old list to expire');

    // Taking an app down works at once, even while it is still in the playlist.
    const shown = async () => (await fetch(`${w.base}/raw/someoneelse`)).status;
    assert.deepEqual(await remote.queue.remove('someoneelse'), { listed: true });
    assert.equal(await shown(), 404);
    await remote.queue.allow('someoneelse');
    assert.equal(await shown(), 200);
    await assert.rejects(remote.queue.remove('neversent'), /not on the hub/);
    await assert.rejects(remote.queue.allow('neversent'), /wasn't removed/);

    s.valid = 'revoked';
    s.time += 3_600_000;
    for (let i = 0; i < 3; i++) assert.equal((await fetch(`${w.base}/api/apps`)).status, 200, 'the last copy');
    assert.equal(await remote.daysLeft(), 0);
    assert.equal(logs.filter((l) => /has ended/.test(l)).length, 1);
    assert.ok(!logs.join().includes('r0') && !logs.join().includes(KEY));
  } finally { w.close(); rmSync(folder, { recursive: true }); }
});

test('the list of apps can live in a playlist of its own', async () => {
  const folder = mkdtempSync(join(tmpdir(), 'spodb-host-')), s = spotify(), first = new SpoDB(memoryStore()), second = new SpoDB(memoryStore());
  const host = () => serve(createHost({ key: KEY, folder, renew: s.renew, open: s.open, now: () => s.time, keep: 3000 }));
  s.playlists.set('hubplaylist', first).set('listplaylist', second);
  await approve(first, { id: 'old', name: 'Old', by: '', version: 'v', songs: 1 });
  await approve(second, { id: 'new', name: 'New', by: '', version: 'v', songs: 1 });
  let w = await host(), remote = remoteHub(w.base, KEY);
  const names = async () => (await (await fetch(`${w.base}/api/apps`)).json()).map((a) => a.name).join();
  try {
    await assert.rejects(pickPlaylist(remote, 'apps'), /login/);
    await remote.signIn({ clientId: 'c', playlist: 'hubplaylist', refresh: 'r0' });
    assert.equal(await names(), 'Old');
    assert.equal(await pickPlaylist(remote, 'apps'), 'hubplaylist');

    await assert.rejects(remote.useApps('missingplaylist'), /can't read/);
    assert.equal(await names(), 'Old');
    assert.deepEqual(await remote.useApps('listplaylist'), { apps: 1 });
    assert.equal(await names(), 'New', 'at once');
    assert.deepEqual([await pickPlaylist(remote, 'apps'), await pickPlaylist(remote, 'hub')], ['listplaylist', 'hubplaylist']);
    assert.equal(await pickPlaylist(remote, 'apps', 'https://open.spotify.com/playlist/listplaylist?si=x'), 'listplaylist');
    await assert.rejects(pickPlaylist(remote, 'apps', 'https://open.spotify.com/playlist/someapp12345'), /list of apps in \S+listplaylist, not/);

    assert.deepEqual(await (await fetch(`${w.base}/api/playlists`)).json(), { front: 'hubplaylist', list: 'listplaylist' });

    // Both a restart and a new sign-in keep it.
    w.close();
    w = await host();
    remote = remoteHub(w.base, KEY);
    await remote.signIn({ clientId: 'c', playlist: 'hubplaylist', refresh: s.valid });
    assert.equal(await names(), 'New');

    // A change in the playlist shows after a few seconds.
    await approve(second, { id: 'more', name: 'More', by: '', version: 'v', songs: 1 });
    s.time += 3001;
    assert.equal(await names(), 'More,New');
  } finally { w.close(); rmSync(folder, { recursive: true }); }
});

test('nothing private works without the key', async () => {
  const folder = mkdtempSync(join(tmpdir(), 'spodb-host-')), w = await serve(createHost({ key: KEY, folder }));
  try {
    for (const path of ['waiting', 'settle', 'remove', 'allow', 'signin', 'apps', 'status', 'refresh', 'nothing']) {
      for (const headers of [{}, { authorization: `Bearer ${KEY}x` }]) assert.equal((await fetch(`${w.base}/api/admin/${path}`, { method: 'POST', body: '{}', headers })).status, 403, path);
    }
    const headers = { authorization: `Bearer ${KEY}` };
    assert.equal((await fetch(`${w.base}/api/admin/status`, { headers })).status, 404);
    assert.equal((await fetch(`${w.base}/api/admin/constructor`, { method: 'POST', body: '{}', headers })).status, 404);
    assert.equal((await fetch(`${w.base}/api/admin/settle`, { method: 'POST', body: '{}', headers })).status, 400);
    assert.equal((await fetch(`${w.base}/api/admin/settle`, { method: 'POST', body: 'x'.repeat(20_000), headers })).status, 413);
    assert.throws(() => createHost({ key: 'short', folder }), /HUB_KEY/);
  } finally { w.close(); rmSync(folder, { recursive: true }); }
});

test("a stranger's server gets neither the key nor the sign-in", async () => {
  const seen = [];
  const w = await serve(async (req, res) => {
    let text = JSON.stringify(req.headers);
    for await (const part of req) text += part;
    seen.push(text);
    res.end('{"proof":"made up"}');
  });
  try {
    await assert.rejects(remoteHub(w.base, KEY).signIn({ refresh: 'secret' }), /doesn't have the same HUB_KEY/);
    assert.equal(seen.length, 1);
    assert.ok(!seen[0].includes(KEY) && !seen[0].includes('secret'));
  } finally { w.close(); }
  assert.throws(() => remoteHub('http://hub.example', KEY), /https/);
  await assert.rejects(remoteHub(w.base, KEY).check(), /isn't answering/);
});

test('renewals are shared, saved, and stop when the sign-in ends', async () => {
  const s = spotify(), saved = [];
  const token = session('c', { refresh: 'r0', renewAt: 0 }, { renew: s.renew, now: () => s.time, save: (t) => saved.push(t.refresh) });
  assert.deepEqual(await Promise.all([token(), token(), token()]), ['a1', 'a1', 'a1']);
  s.time += 3_600_000;
  assert.equal(await token(), 'a2');
  assert.deepEqual(saved, ['r1', 'r2']);
  s.valid = 'other';
  s.time += 3_600_000;
  await assert.rejects(token(), /invalid_grant/);
  s.valid = 'r2';
  await assert.rejects(token(), /invalid_grant/);
});

test('visitors are told apart by address', () => {
  assert.equal(visitorOf('::ffff:1.2.3.4'), '1.2.3.4');
  assert.equal(visitorOf('2a02:a31:1:2:3:4:5:6'), visitorOf('2a02:a31:1:2::9'));
  assert.notEqual(visitorOf('2a02:a31:1:2::1'), visitorOf('2a02:a31:1:3::1'));
  assert.equal(visitorOf('::1'), visitorOf('::1'));
});
