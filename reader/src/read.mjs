// Turns songs copied out of Spotify back into the files and values they hold.
import { replay } from '../../src/log.mjs';
import { picturePage } from '../../src/picture.mjs';
import { parseLocal } from '../../src/uri.mjs';
import { unbrotli } from './brotli.mjs';

const PREFIX = 'site:';
const MAX_FILE = 10 * 1024 * 1024;
const TYPES = {
  html: 'text/html', css: 'text/css', js: 'text/javascript', mjs: 'text/javascript', json: 'application/json', txt: 'text/plain', xml: 'application/xml',
  svg: 'image/svg+xml', png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', avif: 'image/avif', ico: 'image/x-icon', woff2: 'font/woff2',
};

const encode = (text) => new TextEncoder().encode(text);
const decode = (bytes) => new TextDecoder().decode(bytes);
const fromBase64 = (text) => Uint8Array.from(atob(text), (c) => c.charCodeAt(0));
export function toBase64(bytes) {
  let text = '';
  for (let i = 0; i < bytes.length; i += 8192) text += String.fromCharCode(...bytes.subarray(i, i + 8192));
  return btoa(text);
}

/**
 * Reads links or URIs in any text. Returns
 *   songs    how many of them belong to a SpoDB
 *   files    path -> { path, type, songs, bytes() }
 *   values   everything that is not part of a website, as [key, value]
 *   missing  what cannot be read, as { name, lost, total }; lost is 0 for damaged songs
 */
export function readSongs(text, words) {
  const rows = [...text.matchAll(/(?:spotify:local:|https?:\/\/open\.spotify\.com\/local\/)[^\s"'<>]+/g)].map(([song]) => parseLocal(song));
  const { data, latest, stats } = replay(rows);

  // Writes that are newer than what could be read, or all there is.
  const writes = new Map();
  for (const row of rows) {
    const m = !row.malformed && row.album.match(/^spodb[12] [pd] ([0-9a-f]{8}) (\d+)\/(\d+) /);
    if (!m) continue;
    const id = JSON.stringify([row.artist, m[1]]);
    if (!writes.has(id)) writes.set(id, { id: m[1], key: row.artist, seq: row.duration, total: Number(m[3]), seen: new Set() });
    writes.get(id).seen.add(m[2]);
  }
  const missing = [...writes.values()].filter((w) => { const good = latest.get(w.key); return !good || (good.id !== w.id && w.seq > good.seq); })
    .map((w) => ({ name: w.key.replace(PREFIX, ''), lost: w.total - w.seen.size, total: w.total }));

  const files = new Map(), values = [];
  for (const [key, value] of [...data].sort(([a], [b]) => (a < b ? -1 : 1))) {
    const plain = typeof value === 'string';
    if (!key.startsWith(PREFIX) || !(plain || typeof value?.br === 'string')) { values.push([key, value]); continue; }
    const path = key.slice(PREFIX.length), write = latest.get(key);
    let bytes;
    files.set(path, {
      path, type: TYPES[path.split('.').pop().toLowerCase()] ?? 'application/octet-stream',
      songs: Array.from({ length: write.total }, (_, i) => ({ title: write.chunks.get(i), seconds: write.seq })),
      bytes: () => bytes ??= plain ? encode(value) : unbrotli(fromBase64(value.br), words, MAX_FILE),
    });
  }
  return { songs: stats.rows, files, values, missing };
}

/** The stored file an address in a page means, by the same rules as the server. */
export function find(files, address, from = '/') {
  let path;
  try {
    const url = new URL(address, `http://site.invalid${from}`);
    if (url.host !== 'site.invalid') return null;
    path = decodeURIComponent(url.pathname);
  } catch { return null; }
  return files.get(path.endsWith('/') ? `${path}index.html` : path) ?? files.get(`${path}.html`) ?? files.get(`${path}/index.html`) ?? null;
}

const PIECES = /<!--[\s\S]*?-->|(<script\b(?:"[^"]*"|'[^']*'|[^>"'])*>)([\s\S]*?<\/script\s*>)|<style\b[^>]*>[\s\S]*?<\/style\s*>|<([a-z][\w-]*)\b(?:"[^"]*"|'[^']*'|[^>"'])*>/gi;
const ADDRESS = /(\s(?:src|href|poster)\s*=\s*)(?:"([^"]*)"|'([^']*)'|([^\s>"']+))/gi;
const STYLE_URL = /url\(\s*(?:"([^"]*)"|'([^']*)'|([^"')\s]+))\s*\)/gi;
const SLOT = /^<script type="application\/json"[^>]* data-spodb="([^"]+)"/;

/** A stored page that works by itself: files of the site go inside, and it gets the data it asks for. */
export function standalone(site, file) {
  if (file.type.startsWith('image/')) return picturePage(file.type, toBase64(file.bytes()));
  const inside = (found, from) => {
    if (found.type !== 'text/css') return `data:${found.type};base64,${toBase64(found.bytes())}`;
    const css = decode(found.bytes()).replace(STYLE_URL, (whole, a, b, c) => {
      const image = find(site.files, a ?? b ?? c, found.path);
      return image && image.type !== 'text/css' ? `url("${inside(image)}")` : whole;
    });
    return `data:text/css;base64,${toBase64(encode(css))}`;
  };
  const addresses = (tag) => tag.replace(ADDRESS, (whole, name, a, b, c) => {
    const address = (a ?? b ?? c).replace(/&amp;/g, '&');
    const found = /^\s*(#|[a-z][a-z\d+.-]*:)/i.test(address) || !address.trim() ? null : find(site.files, address, file.path);
    return found && found.type !== 'text/html' ? `${name}"${inside(found)}"` : whole;
  });
  return decode(file.bytes()).replace(PIECES, (whole, script, code, tag) => {
    if (tag) return addresses(whole);
    if (!script) return whole;
    const folder = script.match(SLOT)?.[1];
    if (!folder) return addresses(script) + code;
    const texts = [...site.files.values()].filter((f) => f.path.startsWith(folder) && f.path.endsWith('.txt')).map((f) => ({ path: f.path, text: decode(f.bytes()), tracks: f.songs }));
    const data = JSON.stringify({ playlist: null, songs: site.songs, page: file.songs, files: texts });
    return `${script}${data.replaceAll('<', '\\u003c')}</script>`;
  });
}
