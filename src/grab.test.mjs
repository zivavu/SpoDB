import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import test from 'node:test';
import { gzipSync } from 'node:zlib';
import { download, grabPage, isPublic } from './grab.mjs';

/** Grabs `/dir/` of a made-up site. A missing path fails like a real one. */
const grab = (files, options) => grabPage('site.example/dir/', {
  scriptSites: ['cdn.example'],
  get: async (address) => {
    const url = new URL(address), file = files[url.origin === 'https://site.example' ? url.pathname : url.href];
    if (file === undefined) throw new Error('not found');
    return { url, type: 'text/html', bytes: Buffer.from(file) };
  }, ...options,
});

test('a site becomes one page', async () => {
  const { html, missing } = await grab({
    '/dir/': `<!DOCTYPE html><html><head><base href="/dir/"><meta http-equiv="Content-Security-Policy" content="x"><link rel="stylesheet" href="a.css?x=1&amp;y=2" media="print">
<link rel=stylesheet href=https://fonts.example/f.css><link rel="modulepreload" href="m.js"><style>b{background:url('b.png')}</style>
<script defer src="late1.js"></script><script src="first.js"></script><script async src=late2.js></script><script src="//cdn.example/lib.js"></script><script src="gone.js"></script></head>
<body><!-- <img src="no.png"> --><img alt="caf&eacute; > &quot;x&quot;" src=/i.png srcset="1.png 1x, 2.png 2x"><a href="more">m</a><a href="#top">t</a><img src="http://old.example/x.png">
<script type="module" src="m.js"></script><script>const s = '<img src="keep.png">';</script></body></html>`,
    '/dir/a.css': '@import "z.css"; a{b:url(c.png) url(data:x)} /* </style> */', '/dir/first.js': 'first("</script>$&")',
    '/dir/late1.js': 'late1', '/dir/late2.js': 'late2', '/dir/m.js': 'm()',
  });
  for (const part of [
    '<style media="print">@import "https://site.example/dir/z.css"; a{b:url("https://site.example/dir/c.png") url("data:x")} /* <\\/style> */</style>',
    '<link rel=stylesheet href=https://fonts.example/f.css>', '<style>b{background:url("https://site.example/dir/b.png")}</style>',
    '<script>first("<\\/script>$&")</script>', '<script src="https://cdn.example/lib.js"></script>', '<!-- <img src="no.png"> -->',
    '<img alt="caf&eacute; > &quot;x&quot;" src="https://site.example/i.png" srcset="https://site.example/dir/1.png 1x, https://site.example/dir/2.png 2x">',
    '<html><head><base href="https://site.example/dir/"><script>addEventListener', '<a href="https://site.example/dir/more">', '<a href="#top">', '<img src="https://old.example/x.png">',
    `<script>const s = '<img src="keep.png">';</script><script>late1</script><script>late2</script></body></html>`,
  ]) assert.ok(html.includes(part), `${part}\n---\n${html}`);
  for (const gone of ['<base href="/dir/"', 'Content-Security', 'modulepreload']) assert.ok(!html.includes(gone), gone);
  assert.deepEqual(missing, ['https://site.example/dir/gone.js']);
});

test('modules come along with everything they import', async () => {
  const { html, missing } = await grab({
    '/dir/': `<script type="importmap">{"imports":{"lib":"./lib.js","cdn":"https://cdn.example/x.js","add/":"/add/"}}</script>
      <script type="module" src="/js/main.js"></script><script type="module">import { n } from '/js/a.js'; globalThis.inline = n;</script>`,
    '/js/main.js': `import{n}from"./a.js";import lib from'lib';import*as e from"add/e.js";import"https://cdn.example/y.js"
// a comment # 100%
globalThis.main=[n,lib,e.default,import.meta.url,'</script>'];import("./later.js").then(m=>globalThis.later=m.default);import("./none.js");import(\`./tick.js\`);import(\`./\${x}.js\`)`,
    '/js/a.js': 'import{b}from"./b.js";export const n=1;export const f=()=>b;', '/js/b.js': 'import{n}from"./a.js";export const b=()=>n;',
    '/js/tick.js': 'const d=(i,m=d,x=(m.f||(m.f=["js/later.js","js/lazy.css"])))=>x', '/js/lazy.css': 'i{color:red}',
    '/js/later.js': 'export default "żółw"', '/dir/lib.js': 'export default "lib"', '/add/e.js': 'export default "extra"',
  });
  assert.deepEqual(missing, ['https://site.example/js/none.js']);
  assert.equal(html.match(/<\/script>/g).length, 4);
  assert.ok(html.endsWith('<link rel="stylesheet" href="/js/lazy.css" disabled><style>i{color:red}</style>'));
  assert.ok(html.indexOf('<base') < html.indexOf('importmap'));
  const { imports } = JSON.parse(html.match(/<script type="importmap">(.*?)<\/script>/)[1]);
  assert.equal(imports.cdn, 'https://cdn.example/x.js');
  const code = Object.values(imports).filter((v) => v.startsWith('data:')).map((v) => decodeURIComponent(v.replace(/^[^,]*,/, '')));
  const main = code.find((c) => c.includes('globalThis.main'));
  assert.ok(main.includes('import"https://cdn.example/y.js"\n// a comment # 100%\n'));
  assert.ok(main.includes('"https://site.example/js/main.js"') && !/["']\.\//.test(main) && main.includes('import(`./${x}.js`)'), main);
});

test('what is not a page is refused', async () => {
  const words = async (promise) => { try { await promise; } catch (e) { return e.visible && e.message; } };
  assert.match(await words(grabPage('')), /Paste the link/);
  assert.match(await words(grab({})), /couldn't open/);
  assert.match(await words(grab({}, { get: async (url) => ({ url, type: 'image/png', bytes: Buffer.alloc(1) }) })), /isn't a web page/);
});

test('only public addresses count as public', () => {
  for (const ip of ['127.0.0.1', '10.0.0.1', '172.20.0.1', '192.168.1.1', '169.254.169.254', '100.64.0.1', '0.0.0.0', '255.255.255.255',
    '::1', '::', '::ffff:127.0.0.1', '::ffff:8.8.8.8', 'fe80::1', 'fd00::1', '64:ff9b::7f00:1', '2002:7f00:1::', '2001:db8::1', 'localhost']) assert.equal(isPublic(ip), false, ip);
  for (const ip of ['8.8.8.8', '172.32.0.1', '2606:4700::1111']) assert.equal(isPublic(ip), true, ip);
});

test('downloads stay on the public internet and within limits', async () => {
  let hits = 0;
  const server = createServer((req, res) => {
    hits++;
    const { pathname } = new URL(req.url, 'http://x');
    if (pathname === '/inside') return void res.writeHead(302, { location: `http://127.0.0.2:${server.address().port}/secret` }).end();
    if (pathname === '/name') return void res.writeHead(302, { location: `http://localhost:${server.address().port}/secret` }).end();
    if (pathname === '/loop') return void res.writeHead(302, { location: '/loop' }).end();
    if (pathname === '/bomb') return void res.writeHead(200, { 'content-encoding': 'gzip' }).end(gzipSync(Buffer.alloc(100_000)));
    if (pathname === '/big') return void res.writeHead(200).end(Buffer.alloc(100_000));
    if (pathname === '/slow') return;
    res.writeHead(200, { 'content-encoding': 'gzip', 'content-type': 'text/html' }).end(gzipSync('hello'));
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const get = (path, options) => download(base + path, { anyPort: true, max: 50_000, allow: (ip) => ip === '127.0.0.1', ...options });
  try {
    await assert.rejects(download(`${base}/`, { anyPort: true }), /public/);
    await assert.rejects(download('http://localhost/'), /public/);
    await assert.rejects(download('https://example.com:8443/'), /public/);
    assert.equal(hits, 0);
    await assert.rejects(download(`${base}/name`, { anyPort: true, allow: (ip) => ip === '127.0.0.1' && hits === 0 }), /public/, 'a name is checked after a redirect');
    assert.equal(hits, 1);
    assert.equal((await get('/')).bytes.toString(), 'hello');
    const before = hits;
    await assert.rejects(get('/inside'), /public/);
    assert.equal(hits, before + 1);
    await assert.rejects(get('/loop'), /redirecting/);
    await assert.rejects(get('/bomb'), /too big/);
    await assert.rejects(get('/big'), /too big/);
    await assert.rejects(get('/slow', { signal: AbortSignal.timeout(100) }), (e) => /abort|timeout/i.test(e.name));
  } finally { server.close(); server.closeAllConnections(); }
});
