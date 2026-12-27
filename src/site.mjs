#!/usr/bin/env node
// Static websites stored in SpoDB: one key per file, compressed. See README.md.
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { createServer } from 'node:http';
import { extname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { brotliCompressSync, brotliDecompressSync } from 'node:zlib';
import { connect } from './connect.mjs';
import { SpoDB } from './db.mjs';
import { toUri, parseLocal } from './uri.mjs';

const PREFIX = 'site:';
const MAX_FILE = 10 * 1024 * 1024;
const TYPES = {
  '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8', '.json': 'application/json', '.txt': 'text/plain; charset=utf-8',
  '.xml': 'application/xml', '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
  '.gif': 'image/gif', '.webp': 'image/webp', '.avif': 'image/avif', '.ico': 'image/x-icon', '.woff2': 'font/woff2',
};

// -------------------------------------------------------------- publishing

/** All files under a folder as [site path, bytes]. Dotfiles and links are skipped. */
export function readFolder(dir, at = '') {
  return readdirSync(join(dir, at), { withFileTypes: true }).filter((e) => !e.name.startsWith('.')).flatMap((e) => {
    const path = `${at}/${e.name}`;
    if (e.isDirectory()) return readFolder(dir, path);
    return e.isFile() ? [[path, readFileSync(join(dir, path))]] : [];
  });
}

/** Makes the stored site match the given files, writing only what differs. */
export async function publish(db, files) {
  if (!files.some(([path]) => path === '/index.html')) throw new Error('The folder has no index.html');
  const wanted = new Map(files.map(([path, bytes]) => [PREFIX + path, brotliCompressSync(bytes).toString('base64')]));
  await db.refresh();
  const entries = [...wanted].filter(([key, br]) => db.get(key)?.br !== br).map(([key, br]) => ({ key, value: { br } }));
  const updated = entries.map((e) => e.key.slice(PREFIX.length));
  const removed = db.scan(PREFIX).map(([key]) => key).filter((key) => !wanted.has(key));
  await db.writeMany([...entries, ...removed.map((key) => ({ key }))]);
  return { updated, removed: removed.map((key) => key.slice(PREFIX.length)), rows: updated.reduce((n, p) => n + db.rows(PREFIX + p).length, 0) };
}

// ----------------------------------------------------------------- serving

/** Unpacks the stored files once, so requests never touch Spotify. */
export function loadSite(db) {
  const site = new Map();
  for (const [key, value] of db.scan(PREFIX)) {
    const br = Buffer.from(value.br, 'base64');
    const path = key.slice(PREFIX.length);
    site.set(path, {
      path, br, bytes: brotliDecompressSync(br, { maxOutputLength: MAX_FILE }),
      type: TYPES[extname(path).toLowerCase()] ?? 'application/octet-stream',
      etag: `"${createHash('sha256').update(br).digest('hex').slice(0, 16)}"`,
      tracks: db.rows(key).map((r) => ({ title: r.title, seconds: r.duration })),
    });
  }
  return site;
}

export function respond(site, req, res) {
  const send = (status, headers, body = '') => {
    res.writeHead(status, { 'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'no-cache', 'Content-Length': Buffer.byteLength(body), ...headers });
    res.end(req.method === 'HEAD' ? undefined : body);
  };
  if (req.method !== 'GET' && req.method !== 'HEAD') return send(405, { Allow: 'GET, HEAD' });
  let path, url;
  try {
    url = new URL(req.url, 'http://site');
    path = decodeURIComponent(url.pathname);
  } catch { return send(400, {}); }

  // Lets a page show the playlist rows it is made of.
  if (path === '/_spodb.json') {
    const file = site.get(url.searchParams.get('path') ?? '/index.html');
    if (!file) return send(404, {});
    return send(200, { 'Content-Type': 'application/json' }, JSON.stringify({ path: file.path, bytes: file.bytes.length, tracks: file.tracks }));
  }

  if (!site.has(path) && !path.endsWith('/') && site.has(`${path}/index.html`)) {
    // One leading slash only, or "//host" would send visitors to another site.
    return send(308, { Location: `/${url.pathname.replace(/^\/+/, '')}/${url.search}` });
  }
  let status = 200;
  let file = site.get(path.endsWith('/') ? `${path}index.html` : path) ?? site.get(`${path}.html`);
  if (!file) { status = 404; file = site.get('/404.html'); }
  if (!file) return send(404, { 'Content-Type': 'text/plain; charset=utf-8' }, 'Page not found');

  const headers = { 'Content-Type': file.type, ETag: file.etag, Vary: 'Accept-Encoding' };
  if (status === 200 && req.headers['if-none-match'] === file.etag) {
    res.writeHead(304, { ETag: file.etag, Vary: 'Accept-Encoding', 'Cache-Control': 'no-cache' });
    return res.end();
  }
  if (/\bbr\b/.test(req.headers['accept-encoding'] ?? '')) return send(status, { ...headers, 'Content-Encoding': 'br' }, file.br);
  return send(status, headers, file.bytes);
}

/**
 * Checks the playlist version now and then, and reloads only when it changed.
 * If Spotify is unreachable, the last good copy stays up and checks slow down.
 */
export function watch({ db, snapshot, update, log, every = 30_000, slowest = 600_000 }) {
  let seen, delay = every, timer, stopped = false;
  const check = async () => {
    try {
      const now = await snapshot();
      if (now !== seen) {
        await db.refresh();
        update(loadSite(db));
        seen = now;
      }
      delay = every;
    } catch (e) {
      delay = Math.min(delay * 2, slowest);
      log(`Could not check Spotify, still serving the last copy (next try in ${Math.round(delay / 1000)}s): ${e.message}`);
    }
    if (!stopped) timer = setTimeout(check, delay);
  };
  timer = setTimeout(check, 0);
  return () => { stopped = true; clearTimeout(timer); };
}

function listen(getSite, log) {
  const port = Number(process.env.PORT ?? 3000), host = process.env.HOST ?? '127.0.0.1';
  return new Promise((resolve, reject) => {
    const server = createServer((req, res) => respond(getSite(), req, res));
    server.on('error', reject);
    server.listen(port, host, () => { log(`Serving ${getSite().size} file(s) at http://${host}:${port}`); resolve(server); });
  });
}

/** A throwaway in-memory playlist, for previews. */
export function memoryStore() {
  const uris = [];
  return { read: async () => uris.map(parseLocal), append: async (rows, landed) => { uris.push(...rows.map(toUri)); return landed(); } };
}

// --------------------------------------------------------------------- CLI

const USAGE = `Usage:
  node src/site.mjs preview [folder]              try a site without Spotify
  node src/site.mjs publish <playlist> [folder]   store a site in the playlist (--manual to paste yourself)
  node src/site.mjs serve <playlist>              serve the site from the playlist
The folder defaults to "site".`;

async function main(argv) {
  const log = console.log;
  const [command, ...args] = argv.filter((a) => !a.startsWith('--'));
  if (command === 'preview') {
    const db = new SpoDB(memoryStore());
    await publish(db, readFolder(args[0] ?? 'site'));
    const site = loadSite(db);
    log(`Preview only: nothing is read from Spotify. It would take ${db.stats().rows} playlist rows.`);
    await listen(() => site, log);
  } else if (command === 'publish' && args[0]) {
    const files = readFolder(args[1] ?? 'site');
    const { db } = await connect(args[0], { manual: argv.includes('--manual'), log });
    const { updated, removed, rows } = await publish(db, files);
    if (!updated.length && !removed.length) log('Already up to date');
    for (const p of updated) log(`  stored  ${p}`);
    for (const p of removed) log(`  removed ${p}`);
    if (updated.length) log(`Published ${updated.length} file(s) in ${rows} rows`);
  } else if (command === 'serve' && args[0]) {
    const { db, snapshot } = await connect(args[0], { readOnly: true, log });
    let site = loadSite(db);
    if (!site.size) throw new Error('This playlist holds no website yet. Publish one first.');
    await listen(() => site, log);
    watch({ db, snapshot, log, update: (next) => { site = next; log(`Loaded ${next.size} file(s) from Spotify`); } });
  } else {
    log(USAGE);
    process.exitCode = command ? 1 : 0;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).catch((e) => { console.error(`\n${e.message}`); process.exitCode = 1; });
}
