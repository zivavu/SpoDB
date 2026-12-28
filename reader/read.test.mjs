import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { SpoDB } from '../src/db.mjs';
import { packPicture } from '../src/hub.mjs';
import { encodeWrite } from '../src/log.mjs';
import { fillIn, loadSite, memoryStore, publish, readFolder } from '../src/site.mjs';
import { toLink, toUri } from '../src/uri.mjs';
import { build } from './build.mjs';
import { find, readSongs, standalone } from './src/read.mjs';

const words = readFileSync(new URL('src/words.bin', import.meta.url));
const read = (text) => readSongs(text, words);
/** A published site and its songs, as Spotify copies them. */
async function stored(files, spelling = toLink) {
  const store = memoryStore(), db = new SpoDB(store);
  await publish(db, files);
  return { db, songs: (await store.read()).map(spelling) };
}

for (const folder of ['site', 'chiptune', 'openmosh-lite/site']) {
  test(`${folder} comes out as the server shows it`, async () => {
    const files = readFolder(fileURLToPath(new URL(`../${folder}`, import.meta.url)));
    for (const spelling of [toLink, toUri]) {
      const { db, songs } = await stored(files, spelling);
      const got = read(songs.join('\r\n'));
      assert.deepEqual([got.songs, got.missing, got.values], [songs.length, [], []]);
      assert.deepEqual([...got.files.keys()], files.map(([path]) => path).sort());
      for (const [path, bytes] of files) assert.ok(bytes.equals(got.files.get(path).bytes()), path);
      const site = loadSite(db);
      const { pathname } = new URL('http://x/index.html');
      const shown = fillIn(site.get(pathname), site, { playlist: null, songs: songs.length }).bytes().toString();
      assert.equal(standalone(got, got.files.get(pathname)), shown);
    }
  });
}

test('songs in any order, twice, or among others still work; missing ones are named', async () => {
  const { songs } = await stored([['/index.html', Buffer.from(Array.from({ length: 900 }, (_, i) => (i * 7919 % 9973).toString(36)).join(' '))]]);
  const others = ['https://open.spotify.com/track/4uLU6hMCjMI75M1A2tKUQC', 'https://open.spotify.com/local/Band/Album/Song/200', 'hello'];
  const mixed = read([...others, ...songs.toReversed(), songs[0], ...others].join('\n'));
  assert.ok(mixed.files.get('/index.html').bytes().length > 1000);
  assert.deepEqual(mixed.missing, []);
  const partial = read(songs.slice(2).join('\n'));
  assert.deepEqual([partial.files.size, partial.missing], [0, [{ name: '/index.html', lost: 2, total: songs.length }]]);
  assert.deepEqual(read(songs.join('\n').replace(/%22%3A%22./, (m) => `${m.slice(0, -1)}!`)).missing, [{ name: '/index.html', lost: 0, total: songs.length }]);
  assert.equal(read('nothing here').songs, 0);
});

test('only the newest values count, and an unfinished change is reported', () => {
  const write = (key, value, seq) => encodeWrite({ key, value, seq }).rows.map(toLink);
  const got = read([...write('a', 1, 0), ...write('a', { b: [2] }, 1), ...write('gone', 'x', 2), ...write('gone', undefined, 3), ...write('a', 'y'.repeat(500), 4).slice(1)].join('\n'));
  assert.deepEqual(got.values, [['a', { b: [2] }]]);
  assert.deepEqual(got.missing, [{ name: 'a', lost: 1, total: 3 }]);
});

test("a site's own files go inside its pages", async () => {
  const { songs } = await stored(Object.entries({
    '/index.html': '<link rel=stylesheet href="css/a.css?v=1"><img src="/i.png" alt="a > b"><a href="sub/">s</a><img src="https://x.example/i.png"><img src="none.png"><!-- <img src="/i.png"> --><script src="a.js"></script><script>"<img src=/i.png>"</script>',
    '/css/a.css': 'b{background:url(../i.png) url(https://x.example/)}', '/i.png': 'PNG', '/a.js': 'let ż', '/sub/index.html': '<a href="../">up</a>',
  }).map(([path, text]) => [path, Buffer.from(text)]));
  const got = read(songs.join('\n')), page = standalone(got, got.files.get('/index.html'));
  const data = (type, text) => `data:${type};base64,${Buffer.from(text).toString('base64')}`, png = data('image/png', 'PNG');
  assert.equal(page, `<link rel=stylesheet href="${data('text/css', `b{background:url("${png}") url(https://x.example/)}`)}"><img src="${png}" alt="a > b"><a href="sub/">s</a><img src="https://x.example/i.png"><img src="none.png"><!-- <img src="/i.png"> --><script src="${data('text/javascript', 'let ż')}"></script><script>"<img src=/i.png>"</script>`);
  assert.equal(find(got.files, 'sub', '/index.html').path, '/sub/index.html');
  assert.equal(find(got.files, '../', '/sub/index.html').path, '/index.html');
  assert.equal(find(got.files, '//x.example/i.png'), null);
});

test('a playlist with one picture opens as a picture', async () => {
  const { songs, text } = await packPicture(Buffer.from('GIF89a and the rest'));
  const got = read(text), file = got.files.get('/image.gif');
  assert.deepEqual([got.songs, file.type], [songs, 'image/gif']);
  assert.ok(standalone(got, file).includes(`src="data:image/gif;base64,${Buffer.from('GIF89a and the rest').toString('base64')}"`));
});

test('the built file is up to date and asks for nothing from outside', () => {
  const html = readFileSync(new URL('spodb-reader.html', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  assert.equal(html, build(), 'run: node reader/build.mjs');
  assert.ok(!/<(script|link|img|iframe)[^>]+(src|href)="(?!data:)/.test(html));
});
