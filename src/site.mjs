#!/usr/bin/env node
// Static websites stored in SpoDB: one key per file, compressed. See README.md.
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { createServer } from 'node:http';
import { extname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { brotliCompressSync, brotliDecompressSync, constants } from 'node:zlib';
import { connect } from './connect.mjs';
import { SpoDB } from './db.mjs';
import { FIELD_BYTES } from './log.mjs';
import { removeOld } from './tidy.mjs';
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

/** A .txt file that fits in one row is stored as it is, so its track title can be read. */
function pack(path, bytes) {
  const text = bytes.toString();
  const readable = path.endsWith('.txt') && Buffer.from(text).equals(bytes) && Buffer.byteLength(JSON.stringify(text)) <= FIELD_BYTES;
  return readable ? text : { br: brotliCompressSync(bytes).toString('base64') };
}

/** Makes the stored site match the given files, writing only what differs or is in older rows. */
export async function publish(db, files) {
  if (!files.some(([path]) => path === '/index.html')) throw new Error('The folder has no index.html');
  const wanted = new Map(files.map(([path, bytes]) => [PREFIX + path, pack(path, bytes)]));
  await db.refresh();
  const entries = [...wanted].filter(([key, value]) => db.isOld(key) || !isDeepStrictEqual(db.get(key), value)).map(([key, value]) => ({ key, value }));
  const updated = entries.map((e) => e.key.slice(PREFIX.length));
  const removed = db.scan(PREFIX).map(([key]) => key).filter((key) => !wanted.has(key));
  await db.writeMany([...entries, ...removed.map((key) => ({ key }))]);
  return { updated, removed: removed.map((key) => key.slice(PREFIX.length)), rows: updated.reduce((n, p) => n + db.rows(PREFIX + p).length, 0) };
}

// ----------------------------------------------------------------- serving

const etag = (bytes) => `"${createHash('sha256').update(bytes).digest('hex').slice(0, 16)}"`;

/** The stored files by path. Nothing is unpacked until it is sent. */
export function loadSite(db) {
  const site = new Map();
  for (const [key, value] of db.scan(PREFIX)) {
    const plain = typeof value === 'string';
    const stored = Buffer.from(plain ? value : value.br, plain ? 'utf8' : 'base64');
    const path = key.slice(PREFIX.length);
    site.set(path, {
      path, br: plain ? null : stored, bytes: () => (plain ? stored : brotliDecompressSync(stored, { maxOutputLength: MAX_FILE })),
      type: TYPES[extname(path).toLowerCase()] ?? 'application/octet-stream',
      etag: etag(stored),
      tracks: db.rows(key).map((r) => ({ title: r.title, seconds: r.duration })),
    });
  }
  return site;
}

const SLOT = /(<script type="application\/json"[^>]* data-spodb="([^"]+)"[^>]*>)<\/script>/g;

/**
 * Fills <script type="application/json" data-spodb="/folder/"></script> in a page with
 * the text files of that folder, so the page and its data need only one read. The page
 * also gets a link to the playlist and the number of songs in it.
 */
export function fillIn(file, site, { playlist = null, songs = null }) {
  if (!file.type.startsWith('text/html')) return file;
  const html = file.bytes().toString();
  const filled = html.replace(SLOT, (_, tag, folder) => {
    const files = [...site.values()].filter((f) => f.path.startsWith(folder) && f.path.endsWith('.txt'))
      .map((f) => ({ path: f.path, text: f.bytes().toString(), tracks: f.tracks }));
    const data = JSON.stringify({ playlist, songs, page: file.tracks, files });
    return `${tag}${data.replaceAll('<', '\\u003c')}</script>`;
  });
  if (filled === html) return file;
  const bytes = Buffer.from(filled);
  return { ...file, bytes: () => bytes, br: brotliCompressSync(bytes, { params: { [constants.BROTLI_PARAM_QUALITY]: 5 } }), etag: etag(bytes) };
}

/** `readSite` is called for every valid request; it returns { site, ms, playlist, songs }. */
export async function respond(readSite, req, res) {
  try {
    await answer(readSite, req, res);
  } catch {
    // For example a stored file that does not unpack.
    if (!res.headersSent) res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('This file got damaged in the playlist. Publish the site again to fix it.');
  }
}

async function answer(readSite, req, res) {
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

  let read, timing = {};
  try {
    read = await readSite();
    if (read.ms !== undefined) timing = { 'Server-Timing': `spotify;dur=${Math.round(read.ms)}` };
  } catch (e) {
    return send(503, { 'Content-Type': 'text/plain; charset=utf-8', 'Retry-After': String(e.retryAfter || 5) },
      "This site loads from Spotify on every visit, and Spotify isn't answering right now. Try again in a moment.");
  }

  const { site } = read;

  // Lets a page show the playlist rows it is made of.
  if (path === '/_spodb.json') {
    const file = site.get(url.searchParams.get('path') ?? '/index.html');
    if (!file) return send(404, {});
    return send(200, { 'Content-Type': 'application/json' }, JSON.stringify({ path: file.path, bytes: file.bytes().length, tracks: file.tracks }));
  }

  if (!site.has(path) && !path.endsWith('/') && site.has(`${path}/index.html`)) {
    // One leading slash only, or "//host" would send visitors to another site.
    return send(308, { Location: `/${url.pathname.replace(/^\/+/, '')}/${url.search}` });
  }
  let status = 200;
  let file = site.get(path.endsWith('/') ? `${path}index.html` : path) ?? site.get(`${path}.html`);
  if (!file) { status = 404; file = site.get('/404.html'); }
  if (!file) return send(404, { 'Content-Type': 'text/plain; charset=utf-8' }, 'Page not found');

  file = fillIn(file, site, read);
  const headers = { 'Content-Type': file.type, ETag: file.etag, Vary: 'Accept-Encoding', ...timing };
  if (status === 200 && req.headers['if-none-match'] === file.etag) {
    res.writeHead(304, { ETag: file.etag, Vary: 'Accept-Encoding', 'Cache-Control': 'no-cache' });
    return res.end();
  }
  if (file.br && /\bbr\b/.test(req.headers['accept-encoding'] ?? '')) return send(status, { ...headers, 'Content-Encoding': 'br' }, file.br);
  return send(status, headers, file.bytes());
}

/**
 * Reads the site from Spotify every time and keeps no copy. Requests arriving
 * while a read is under way share its result. After an error or a rate limit it
 * stays away from Spotify for as long as asked, since pushing on makes it worse.
 */
export function liveReader(open, log, playlist = null) {
  let reading = null, blockedUntil = 0;
  return () => {
    const left = Math.ceil((blockedUntil - Date.now()) / 1000);
    if (left > 0) return Promise.reject(Object.assign(new Error('Waiting for Spotify'), { retryAfter: left }));
    reading ??= (async () => {
      const start = performance.now();
      try {
        const db = await open();
        const site = loadSite(db);
        const ms = performance.now() - start;
        log(`Read from Spotify in ${Math.round(ms)} ms`);
        return { site, ms, playlist, songs: db.stats().rows };
      } catch (e) {
        e.retryAfter ||= 2;
        blockedUntil = Date.now() + e.retryAfter * 1000;
        log(`Spotify did not answer, trying again in ${e.retryAfter}s: ${e.message}`);
        throw e;
      } finally { reading = null; }
    })();
    return reading;
  };
}

function listen(readSite, log) {
  const port = Number(process.env.PORT ?? 3000), host = process.env.HOST ?? '127.0.0.1';
  return new Promise((resolve, reject) => {
    const server = createServer((req, res) => void respond(readSite, req, res));
    server.on('error', reject);
    server.listen(port, host, () => { log(`Listening at http://${host}:${port}`); resolve(server); });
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
    log(`Preview only: nothing is read from Spotify. It would take ${db.stats().rows} playlist rows.`);
    await listen(async () => ({ site: loadSite(db), songs: db.stats().rows }), log);
  } else if (command === 'publish' && args[0]) {
    const files = readFolder(args[1] ?? 'site');
    const { id, db } = await connect(args[0], { manual: argv.includes('--manual'), log });
    const { updated, removed, rows } = await publish(db, files);
    if (!updated.length && !removed.length) log('Already up to date');
    for (const p of updated) log(`  stored  ${p}`);
    for (const p of removed) log(`  removed ${p}`);
    if (updated.length) log(`Published ${updated.length} file(s) in ${rows} rows`);
    await removeOld(db, { id, log });
  } else if (command === 'serve' && args[0]) {
    const { id, db, open } = await connect(args[0], { readOnly: true, log });
    if (!loadSite(db).size) throw new Error('This playlist holds no website yet. Publish one first.');
    await listen(liveReader(open, log, `https://open.spotify.com/playlist/${id}`), log);
  } else {
    log(USAGE);
    process.exitCode = command ? 1 : 0;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).catch((e) => { console.error(`\n${e.message}`); process.exitCode = 1; });
}
