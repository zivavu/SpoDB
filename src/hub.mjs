#!/usr/bin/env node
// A gallery of one-page apps, each stored in its author's own playlist. The hub's
// playlist holds the front page, stored like any site. The list of approved apps,
// "app:<playlist id>" -> { name, by, version, songs }, is there too or in another one.
import { createHash, randomBytes } from 'node:crypto';
import { appendFileSync, readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { isIPv6 } from 'node:net';
import { createInterface } from 'node:readline/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { brotliCompress, constants } from 'node:zlib';
import { connect, loadEnv, openWith } from './connect.mjs';
import { SpoDB } from './db.mjs';
import { grabPage, problem } from './grab.mjs';
import { FIELD_BYTES, MAX_CHUNKS, encodeWrite } from './log.mjs';
import { remoteHub } from './remote.mjs';
import { fillIn, loadSite, memoryStore, publish, readFolder } from './site.mjs';
import { authorize, playlistId, session } from './spotify.mjs';
import { PICTURE, picturePage, pictureType } from './picture.mjs';
import { removeOld } from './tidy.mjs';
import { parseLocal, toUri } from './uri.mjs';

const compress = promisify(brotliCompress);
const PREFIX = 'app:';
const PAGE = '/index.html';
const MAX_HTML = 5 * 1024 * 1024;
/** How many bytes of apps to keep in memory. */
const MAX_KEPT = 100 * 1024 * 1024;
/** One full app plus what is left of older versions. */
const MAX_ITEMS = 2 * MAX_CHUNKS;
/** How many apps can be up before anyone checks them. */
const MAX_UNCHECKED = 500;
const KEEP_MS = 60_000;

/** Sites that apps can load scripts from. A script from anywhere else could easily change after a review. */
export const SCRIPT_SITES = [
  'cdn.jsdelivr.net', 'unpkg.com', 'cdnjs.cloudflare.com', 'esm.sh', 'cdn.tailwindcss.com', 'code.jquery.com', 'ajax.googleapis.com',
];

// Apps are strangers' code. The sandbox gives each one an origin of its own, so it
// cannot touch the hub or other apps. fetch() to other sites stays off.
export const APP_POLICY = [
  'sandbox allow-scripts allow-forms allow-modals allow-downloads allow-pointer-lock allow-popups allow-popups-to-escape-sandbox',
  "default-src 'none'", `script-src 'unsafe-inline' 'unsafe-eval' blob: data: ${SCRIPT_SITES.map((s) => `https://${s}`).join(' ')}`,
  "style-src 'unsafe-inline' data: blob: https:", 'img-src data: blob: https:', 'font-src data: blob: https:', 'media-src data: blob: https:', 'connect-src data: blob:', 'worker-src data: blob:',
  "form-action 'none'", 'base-uri https:', "frame-ancestors 'self'",
].join('; ');

// ------------------------------------------------------------------- apps

/**
 * What the tags of a page load from elsewhere, and which of that the hub blocks.
 * Only a hint: scripts can load more while they run.
 */
export function outside(html) {
  const loads = new Set(), blocked = new Set();
  // Text inside scripts is not markup.
  const markup = html.replace(/<!--[\s\S]*?-->/g, '').replace(/(<script\b[^>]*>)[\s\S]*?<\/script\s*>/gi, '$1');
  for (const [tag, name] of markup.matchAll(/<(script|link|img|source|video|audio|iframe|object|embed)\b(?:"[^"]*"|'[^']*'|[^>"'])*>/gi)) {
    const kind = name.toLowerCase();
    if (kind === 'link' && !/\brel\s*=\s*["']?[^"'>]*\b(stylesheet|modulepreload)\b/i.test(tag)) continue;
    if (kind === 'link' && /\sdisabled\b/i.test(tag)) continue;
    for (const m of tag.matchAll(/\s(?:src|href|poster|data)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/gi)) {
      const address = (m[1] ?? m[2] ?? m[3]).trim();
      if (!address || /^(data|blob|about|javascript):|^#/i.test(address)) continue;
      const url = URL.parse(address, 'relative://page');
      const script = kind === 'script' || /\bmodulepreload\b/i.test(tag);
      const fine = url?.protocol === 'https:' && !/^(iframe|object|embed)$/.test(kind) && (!script || SCRIPT_SITES.includes(url.host));
      (fine ? loads : blocked).add(address);
    }
  }
  return { loads: [...loads], blocked: [...blocked] };
}

/** The songs to paste for a page, one URI per line. */
export async function packPage(html) {
  if (!/<[a-z!]/i.test(html)) throw problem(400, "That doesn't look like HTML. Paste the whole page, tags included.");
  const bytes = Buffer.from(html);
  if (bytes.length > MAX_HTML) throw problem(400, 'That page is over 5 MB. Try making it smaller.');
  return { ...(await packFile(PAGE, bytes, 'page')), blocked: outside(html).blocked };
}

/** The songs to paste for a picture. */
export async function packPicture(bytes) {
  const type = pictureType(bytes);
  if (!type) throw problem(400, "That isn't a picture the hub can store. Try a JPG, PNG, WebP or GIF.");
  return { ...(await packFile(`/image.${type}`, bytes, 'picture')), blocked: [] };
}

async function packFile(path, bytes, what) {
  // The best level takes several seconds on a big page, and the next one is almost as good.
  const params = { [constants.BROTLI_PARAM_QUALITY]: bytes.length > 1024 * 1024 ? 10 : 11 };
  const value = { br: (await compress(bytes, { params })).toString('base64') };
  const needs = Math.ceil(JSON.stringify(value).length / FIELD_BYTES);
  if (needs > MAX_CHUNKS) throw problem(400, `That ${what} would take ${needs} songs, and the limit is ${MAX_CHUNKS}. Try making it smaller.`);
  const { rows } = encodeWrite({ key: `site:${path}`, value, seq: 1 });
  return { songs: rows.length, text: rows.map(toUri).join('\n') };
}

/** Changes whenever any file of the site does. */
export function siteVersion(site) {
  const hash = createHash('sha256');
  for (const [path, file] of [...site].sort(([a], [b]) => (a < b ? -1 : 1))) {
    const stored = file.br ?? file.bytes();
    hash.update(`${JSON.stringify(path)} ${stored.length}\n`).update(stored);
  }
  return hash.digest('base64url');
}

/** A new picture can be pasted below the old one, and be of another type. */
function newestPicture(db) {
  const last = (key) => Math.max(...db.rows(key).map((r) => r.position));
  const keys = db.scan('site:/image.').map(([key]) => key).filter((key) => PICTURE.test(key.slice(5)));
  return keys.sort((a, b) => last(b) - last(a))[0]?.slice(5);
}

/** Checks the app in a playlist and gets it ready to show. */
export async function readApp(id, open) {
  let db;
  try { db = await open(id, MAX_ITEMS); } catch (e) {
    if (e.tooLong) throw problem(422, 'That playlist has too many songs. Make a new one with just your app in it.');
    if (e.status === 403 || e.status === 404) throw problem(404, "Spotify can't find that playlist. Check the link, and make sure the playlist is public.");
    throw e;
  }
  const { rows: songs, brokenWrites } = db.stats();
  const path = db.has(`site:${PAGE}`) ? PAGE : newestPicture(db);
  if (!path) {
    if (brokenWrites) throw problem(422, `Some songs are missing. Spotify has ${songs} so far. If you just pasted them, wait a moment and try again. Otherwise paste the missing ones again, and if Spotify asks about duplicates, choose "Add new ones".`);
    throw problem(422, "There's no page or picture in that playlist. Paste the songs from step 2 into it first.");
  }
  try {
    const site = loadSite(db);
    const file = site.get(path);
    if (file.bytes().length > MAX_HTML) throw new Error('Too big');
    const page = path !== PAGE ? Buffer.from(picturePage(file.type, file.bytes().toString('base64'))) : fillIn(file, site, { playlist: `https://open.spotify.com/playlist/${id}`, songs }).bytes();
    return { id, songs, version: siteVersion(site), page };
  } catch { throw problem(422, "The app in that playlist can't be unpacked. Clear the playlist and paste the songs again."); }
}

export function listApps(db) {
  return db.scan(PREFIX).map(([key, value]) => ({ ...value, id: key.slice(PREFIX.length), at: db.rows(key)[0].duration }))
    .sort((a, b) => b.at - a.at).map(({ at, ...app }) => app);
}

/** Puts hub/index.html in the hub's playlist. Tells whether anything had to change. */
export const publishFront = async (db) => (await publish(db, [[PAGE, Buffer.from(page('index'))]])).updated.length > 0;

/** The front page from the hub's playlist, if there is one that can be read. */
function storedFront(db) {
  try { return loadSite(db).get(PAGE)?.bytes().toString(); } catch { return undefined; }
}

export const approve = (db, { id, name, by, version, songs }) => db.put(PREFIX + id, { name, by, version, songs });

const tidy = (text, max, what) => {
  const s = String(text ?? '').replace(/[\p{Cc}\p{Cf}\s]+/gu, ' ').trim().toWellFormed();
  if ([...s].length > max) throw problem(400, `${what} can be up to ${max} characters long.`);
  return s;
};

/**
 * Remembers results for a minute, since every read counts against one Spotify
 * account. An old result is better than an error while Spotify does not answer.
 */
export function remember(load, { keep = KEEP_MS, size = 50, weigh = () => 0, now = Date.now } = {}) {
  const kept = new Map(), pending = new Map();
  const tooMuch = () => kept.size > size || [...kept.values()].reduce((sum, { value }) => sum + weigh(value), 0) > MAX_KEPT;
  let blockedUntil = 0;
  return (key = '', { fresh = false } = {}) => {
    const old = kept.get(key);
    if (old && !fresh && now() - old.at < keep) return Promise.resolve(old.value);
    if (pending.has(key)) return pending.get(key);
    const run = (async () => {
      try {
        if (now() < blockedUntil) throw Object.assign(new Error('Waiting for Spotify'), { retryAfter: Math.ceil((blockedUntil - now()) / 1000) });
        const value = await load(key);
        kept.delete(key);
        kept.set(key, { value, at: now() });
        while (kept.size > 1 && tooMuch()) kept.delete(kept.keys().next().value);
        return value;
      } catch (e) {
        if (e.visible) { kept.delete(key); throw e; }
        if (e.retryAfter) blockedUntil = Math.max(blockedUntil, now() + e.retryAfter * 1000);
        if (old && !fresh) return old.value;
        throw e;
      } finally { pending.delete(key); }
    })();
    pending.set(key, run);
    return run;
  };
}

// ------------------------------------------------------------------ queue

/**
 * What happened to the apps since the list in the playlist, as entries that are only ever
 * added. Sent apps are on the hub at once, and stay here until someone has checked them.
 */
export function queueOf(read, add) {
  const replay = () => {
    const unchecked = new Map(), removed = new Set();
    for (const entry of read()) {
      if (entry.removed !== undefined) {
        unchecked.delete(entry.id);
        if (entry.removed) removed.add(entry.id); else removed.delete(entry.id);
      } else if (!entry.settled) unchecked.set(entry.id, entry);
      else if (unchecked.get(entry.id)?.version === entry.version) unchecked.delete(entry.id);
    }
    return { unchecked, removed };
  };
  return {
    send: async (app) => add(app),
    settle: async ({ id, version }) => add({ id, version, settled: true }),
    /** Takes an app down, and keeps its playlist from being sent again. */
    remove: async (id) => add({ id, removed: true }),
    /** Lets it be sent again. */
    allow: async (id) => add({ id, removed: false }),
    /** The newest version of each app that nobody has checked. */
    waiting: () => [...replay().unchecked.values()],
    removed: () => replay().removed,
  };
}

/** In a local file, so the server and a review can both use it. */
export const fileQueue = (file) => queueOf(
  () => { try { return readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)); } catch (e) { if (e.code === 'ENOENT') return []; throw e; } },
  (entry) => appendFileSync(file, `${JSON.stringify(entry)}\n`),
);

export function memoryQueue() {
  const entries = [];
  return queueOf(() => entries, (entry) => { entries.push(entry); });
}

// ----------------------------------------------------------------- server

const reader = () => readFileSync(new URL('../reader/spodb-reader.html', import.meta.url));
const page = (name) => readFileSync(new URL(`../hub/${name}.html`, import.meta.url), 'utf8');
const escape = (s) => String(s).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

/** Who to count a request against. One IPv6 connection has a whole /64 of addresses. */
export function visitorOf(address = '') {
  const ip = address.replace(/^::ffff:(?=[\d.]+$)/i, '');
  return isIPv6(ip) ? [...ip.split('::')[0].split(':'), 0, 0, 0, 0].slice(0, 4).join(':') : ip;
}

export const body = async (req, max) => (await bodyBytes(req, max)).toString();

async function bodyBytes(req, max) {
  const parts = [];
  let size = 0;
  for await (const part of req) {
    size += part.length;
    if (size > max) throw problem(413, 'That is over 5 MB. Try making it smaller.', { close: true });
    parts.push(part);
  }
  return Buffer.concat(parts);
}

/**
 *   openHub()        -> the database with the front page
 *   openList()       -> the one with the list of apps, if that is another
 *   openApp(id, max) -> the database in any playlist
 *   playlists()      -> { front, list }: the ids of those two, for links
 *   queue            -> see queueOf()
 *   grab(address)    -> a public web page as one file; see grab.mjs
 *   onPack(packed)   -> called with the songs of every page and picture that was packed
 *   addressOf(req)   -> the visitor's IP address
 *   patience         -> how many ms the front page waits for Spotify
 * The handler's refresh(id) reads both again, and that app. Its has(id) tells whether the list has an app.
 */
export function createHub({ openHub, openList = openHub, openApp, playlists = () => ({}), queue, grab = (a) => grabPage(a, { scriptSites: SCRIPT_SITES }), onPack, addressOf = (req) => req.socket.remoteAddress, patience = 3000, keep, log = () => {}, now = Date.now }) {
  let front;
  const readFront = remember(async () => { front = storedFront(await openHub()); }, { now, keep });
  const list = remember(async () => listApps(await openList()), { now, keep });
  /** The sent ones first, then the list from the playlist. */
  const apps = async () => {
    const stored = await list(''), sent = queue.waiting().sort((a, b) => b.at - a.at), removed = queue.removed();
    return [...sent, ...stored.filter((a) => !sent.some((s) => s.id === a.id))].filter((a) => !removed.has(a.id));
  };
  /** Spotify being slow or down must not take the front page with it. */
  const frontPage = async () => {
    let timer;
    await Promise.race([readFront('').catch(() => {}), new Promise((r) => { timer = setTimeout(r, patience); })]);
    clearTimeout(timer);
    return front ?? page('index').replace('So are <a id="front">this page</a> and', 'So is<span id="front"></span>');
  };
  const app = remember((id) => readApp(id, openApp), { now, keep, weigh: ({ page }) => page.length });
  const sent = new Map(), grabbed = new Map();
  let packing = 0, grabbing = 0;

  /** Puts a new app, or a new version of one, on the hub. */
  async function add({ id, name, by }, { version, songs }) {
    if (queue.waiting().some((w) => w.id === id && w.version === version)) return;
    await queue.send({ id, name, by, version, songs, at: now() });
    log(`To check: ${name} (https://open.spotify.com/playlist/${id})`);
  }

  /** Only so many requests per address in ten minutes. */
  const slowDown = (sent, address, limit, message) => {
    const recent = (sent.get(address) ?? []).filter((t) => now() - t < 600_000);
    if (recent.length >= limit) throw problem(429, message);
    if (sent.size > 10_000) sent.clear();
    sent.set(address, [...recent, now()]);
  };

  async function submit(input, address) {
    const name = tidy(input.name, 60, 'The name'), by = tidy(input.by, 40, 'The creator name');
    if (!name) throw problem(400, 'Give your app a name.');
    let id;
    try { id = playlistId(String(input.link ?? '').trim()); } catch { throw problem(400, "That isn't a Spotify playlist link. In Spotify, use Share, then Copy link to playlist."); }
    slowDown(sent, address, 10, "You've sent a lot of apps. Try again in ten minutes.");
    if (queue.removed().has(id)) throw problem(403, 'This app was taken off the hub.');
    const found = await app(id, { fresh: true }), known = (await apps()).find((a) => a.id === id);
    // Anyone can send anyone's playlist, so that must not rename the app in it.
    if (!known && queue.waiting().length >= MAX_UNCHECKED) throw problem(503, 'The hub is full right now. Try again another day.');
    if (known?.version !== found.version) await add(known ?? { id, name, by }, found);
    return { id, name: known?.name ?? name, songs: found.songs, known: !!known };
  }

  async function answer(req, res) {
    const send = (status, type, content, headers = {}) => {
      const bytes = Buffer.from(content);
      res.writeHead(status, {
        'Content-Type': `${type}; charset=utf-8`, 'Content-Length': bytes.length, 'Cache-Control': 'no-cache',
        'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'same-origin', ...headers,
      });
      res.end(req.method === 'HEAD' ? undefined : bytes);
    };
    const json = (value) => send(200, 'application/json', JSON.stringify(value));
    const showApp = (content, headers) => send(200, 'text/html', content, { 'Content-Security-Policy': APP_POLICY, ...headers });
    const show = (status, source, fields = {}) => {
      fields = { origin: `https://${req.headers.host}`, ...fields };
      const nonce = randomBytes(16).toString('base64');
      const html = source.replace(/\{\{(\w+)\}\}/g, (_, key) => escape(fields[key] ?? '')).replaceAll('<script>', `<script nonce="${nonce}">`);
      send(status, 'text/html', html, {
        'Content-Security-Policy': `default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}'; img-src data:; connect-src 'self'; frame-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'`,
      });
    };
    /** An app as it is in its playlist now. A changed one needs to be checked again. */
    const live = async (id) => {
      const entry = (await apps()).find((a) => a.id === id);
      if (!entry) throw problem(404, "There's no app at this address.");
      const found = await app(id);
      if (found.version !== entry.version) await add(entry, found);
      return { ...entry, ...found };
    };

    const { pathname } = new URL(req.url, 'http://hub');
    const [, route, id = '', more] = pathname.split('/');
    const get = req.method === 'GET' || req.method === 'HEAD';
    try {
      if (get && pathname === '/') return show(200, await frontPage());
      // The picture in link previews.
      if (get && pathname === '/card.png') {
        const picture = readFileSync(new URL('../hub/card.png', import.meta.url));
        res.writeHead(200, { 'Content-Type': 'image/png', 'Content-Length': picture.length, 'Cache-Control': 'public, max-age=86400', 'X-Content-Type-Options': 'nosniff' });
        return void res.end(req.method === 'HEAD' ? undefined : picture);
      }
      // The reader brings its own rules, which the pages it opens have to share.
      if (get && pathname === '/reader') return send(200, 'text/html', reader(), { 'Content-Security-Policy': "frame-ancestors 'none'" });
      if (get && pathname === '/api/apps') return json((await apps()).map(({ id, name, by, songs }) => ({ id, name, by, songs })));
      if (get && pathname === '/api/playlists') return json(playlists());
      if (get && pathname === '/api/health') return json({ ok: true });
      if (get && route === 'app' && more === undefined) {
        const { name, by, songs } = await live(id);
        return show(200, page('app'), { id, name, by: by && `by ${by}`, songs });
      }
      if (get && route === 'raw' && more === undefined) return showApp((await live(id)).page);
      if (req.method === 'POST' && route === 'api') {
        // Other sites must not use the hub to show or send pages. (A "no-referrer" policy
        // would hide the origin of the hub's own form too.)
        if (req.headers.origin && new URL(req.headers.origin === 'null' ? 'null:' : req.headers.origin).host !== req.headers.host) throw problem(403, 'Use the form on the hub.');
        if (!req.headers.origin && id === 'preview') throw problem(403, 'Use the form on the hub.');
        if (id === 'pack' || id === 'picture') {
          const bytes = await bodyBytes(req, MAX_HTML);
          if (packing >= 3) throw problem(503, 'The hub is busy. Try again in a moment.');
          packing++;
          try { const packed = await (id === 'pack' ? packPage(bytes.toString()) : packPicture(bytes)); await onPack?.(packed); return json(packed); } finally { packing--; }
        }
        if (id === 'grab') {
          const address = await body(req, 5000);
          slowDown(grabbed, visitorOf(addressOf(req)), 20, "You've opened a lot of websites. Try again in ten minutes.");
          if (grabbing >= 3) throw problem(503, 'The hub is busy. Try again in a moment.');
          grabbing++;
          try {
            const page = await grab(address);
            if (Buffer.byteLength(page.html) > MAX_HTML) throw problem(422, 'That page is too big for the hub.');
            return json(page);
          } finally { grabbing--; }
        }
        // A text/plain form sends "html=" and then the page as it is.
        if (id === 'preview') return showApp((await body(req, MAX_HTML * 1.1)).replace(/^html=/, ''));
        if (id === 'submit') {
          let input;
          try { input = JSON.parse(await body(req, 10_000)) ?? {}; } catch { throw problem(400, 'The form did not arrive whole. Try again.'); }
          return json(await submit(input, visitorOf(addressOf(req))));
        }
      }
      throw problem(404, "There's nothing at this address.");
    } catch (e) {
      if (!e.visible) log(`${req.method} ${pathname}: ${e.message}`);
      const status = e.visible ? e.status : 503;
      const message = e.visible ? e.message : "Spotify isn't answering right now. Try again in a moment.";
      if (e.close) res.setHeader('Connection', 'close');
      if (!e.visible) res.setHeader('Retry-After', String(e.retryAfter || 5));
      if (route === 'api') return send(status, 'application/json', JSON.stringify({ error: message }));
      show(status, page('message'), { message });
    }
  }
  const handler = (req, res) => void answer(req, res).catch((e) => { log(e.message); res.destroy(); });
  return Object.assign(handler, {
    refresh: (id) => Promise.all([list('', { fresh: true }), readFront('', { fresh: true }), id && app(id, { fresh: true }).catch(() => {})]),
    has: async (id) => (await list('')).some((a) => a.id === id),
  });
}

export function listen(handler, port, log) {
  const host = process.env.HOST ?? '127.0.0.1';
  return new Promise((resolve, reject) => {
    const server = createServer(handler);
    server.on('error', reject);
    server.listen(port, host, () => { log(`Listening at http://${host}:${server.address().port}`); resolve(server); });
  });
}

// --------------------------------------------------------------------- CLI

const USAGE = `Usage:
  node src/hub.mjs preview                       try the hub without Spotify
  node src/hub.mjs waiting                       list the apps nobody has checked yet
  node src/hub.mjs review [app playlist]         keep them or take them down, or just one (--manual to paste yourself)
  node src/hub.mjs remove <app playlist>         take an app off the hub for good
  node src/hub.mjs allow <app playlist>          let a removed app be sent again
  node src/hub.mjs front                         put the front page in the hub's playlist
A hub on a server (set HUB_SERVER and HUB_KEY, here or in .env):
  node src/hub.mjs login <hub playlist>          sign it in to Spotify
  node src/hub.mjs apps <playlist>               keep its list of checked apps in this playlist
A hub on this computer:
  node src/hub.mjs serve <hub playlist> [list]   run it, with the list of apps in a second playlist if you like
  review, remove and front need the playlist too, right after the command`;

/** Everything in memory. Whatever you packed last is in every playlist you link to. */
export async function previewHub(log = () => {}) {
  const hub = new SpoDB(memoryStore()), stored = new Map();
  const example = async (id, name, folder) => {
    const db = new SpoDB(memoryStore());
    await publish(db, readFolder(fileURLToPath(new URL(`../${folder}`, import.meta.url))));
    stored.set(id, db);
    await approve(hub, { ...(await readApp(id, async () => db)), name, by: '' });
  };
  await example('exampleMusic1', 'None of these songs exist', 'chiptune');
  await example('exampleMosh1', 'OpenMosh Lite', 'openmosh-lite/site');
  await publishFront(hub);
  let last = new SpoDB(memoryStore());
  return createHub({
    log, keep: 0, openHub: async () => hub,
    openApp: async (id) => (stored.has(id) ? stored : stored.set(id, last)).get(id),
    onPack: async ({ text }) => {
      const store = memoryStore();
      await store.append(text.split('\n').map(parseLocal), () => {});
      last = await new SpoDB(store).refresh();
    },
    queue: memoryQueue(),
  });
}

/** Only the waiting app in one playlist. */
export function onlyApp(waiting, link) {
  const id = playlistId(link), found = waiting.filter((app) => app.id === id);
  if (!found.length) throw new Error('There is nothing to check in that playlist. Run "node src/hub.mjs waiting" to see where there is.');
  return found;
}

/** The unchecked apps as text, oldest first, each with the commands for it. `list` is for a hub without a server. */
export function listWaiting(waiting, list = '') {
  if (!waiting.length) return 'Every app is checked.';
  const apps = waiting.map(({ id, name, by, songs, at }) => [
    `${name}${by && ` by ${by}`}, ${songs} ${songs === 1 ? 'song' : 'songs'}`,
    ...(at ? [`  sent      ${new Date(at).toLocaleString('en-GB', { dateStyle: 'medium', timeStyle: 'short' })}`] : []),
    `  playlist  https://open.spotify.com/playlist/${id}`,
    `  review    node src/hub.mjs review ${list}"https://open.spotify.com/playlist/${id}"`,
    `  remove    node src/hub.mjs remove ${list}"https://open.spotify.com/playlist/${id}"`,
  ].join('\n'));
  const all = waiting.length > 1 ? [`To review all of them: node src/hub.mjs review${list && ` ${list.trim()}`}`] : [];
  return [`${waiting.length} ${waiting.length === 1 ? 'app is on the hub and nobody has checked it' : 'apps are on the hub and nobody has checked them'} yet.`, ...apps, ...all].join('\n\n');
}

/** Goes through the unchecked apps. The ones to keep go in the list, the others come off the hub. `ask` puts a question to the reviewer. */
export async function review({ db, openOther, queue, ask, log }) {
  let current;
  const yes = (reply) => reply.trim().toLowerCase() === 'y';
  const takeDown = async (id) => { await queue.remove(id); if (db.has(PREFIX + id)) await db.delete(PREFIX + id); log('Taken down.'); };
  const server = await listen((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Content-Security-Policy': APP_POLICY, 'Cache-Control': 'no-store' });
    res.end(current);
  }, 0, () => {});
  try {
    for (const entry of await queue.waiting()) {
      let app;
      try { app = await readApp(entry.id, openOther); } catch (e) {
        if (!e.visible) throw e;
        log(`\n${entry.name}: ${e.message}`);
        if (yes(await ask('Take it off the hub? (y = yes, Enter = leave it) '))) await takeDown(entry.id);
        continue;
      }
      current = app.page;
      log(`\n${entry.name}${entry.by && ` by ${entry.by}`}, ${app.songs} songs${db.has(PREFIX + entry.id) ? ' (a new version of an app you kept)' : ''}`);
      log(`  playlist  https://open.spotify.com/playlist/${entry.id}\n  try it    http://127.0.0.1:${server.address().port}`);
      const { loads, blocked } = outside(app.page.toString());
      for (const address of loads) log(`  loads     ${address}`);
      for (const address of blocked) log(`  blocked   ${address}`);
      const reply = await ask('Keep it? (y = yes, n = take it down, Enter = decide later) ');
      if (yes(reply)) {
        await approve(db, { ...entry, version: app.version, songs: app.songs });
        // It may have changed since the hub last looked.
        for (const version of new Set([entry.version, app.version])) await queue.settle({ id: entry.id, version });
        log('Kept.');
      }
      if (reply.trim().toLowerCase() === 'n') await takeDown(entry.id);
    }
  } finally { server.close(); server.closeAllConnections(); }
}

const linkTo = (id) => `https://open.spotify.com/playlist/${id}`;

/**
 * Which playlist a command writes to: "hub" has the front page, "apps" the list. A server
 * knows its own. Writing to any other by mistake would change nothing on the hub.
 */
export async function pickPlaylist(server, kind, given) {
  if (!server) return given;
  const id = (await server.status())[kind];
  if (!id) throw new Error('The server needs signing in to Spotify first. Run "login".');
  if (given && playlistId(given) !== id) {
    throw new Error(`The hub keeps its ${kind === 'apps' ? 'list of apps' : 'front page'} in ${linkTo(id)}, not in the playlist you gave. Run the command without a playlist.`);
  }
  return id;
}

async function main(argv) {
  const log = console.log;
  loadEnv();
  const [command, ...args] = argv.filter((a) => !a.startsWith('--'));
  const manual = argv.includes('--manual');
  const port = Number(process.env.PORT ?? 3000);
  const server = process.env.HUB_SERVER && command !== 'preview' && command !== 'serve' ? remoteHub(process.env.HUB_SERVER, process.env.HUB_KEY) : null;
  const queue = server?.queue ?? fileQueue(fileURLToPath(new URL('../hub-queue.jsonl', import.meta.url)));
  if (command === 'preview') {
    const hub = await previewHub(log);
    log('Preview only: nothing touches Spotify, and an app you send is gone when you stop this.');
    await listen(hub, port, log);
  } else if (command === 'serve' && args[0]) {
    const { id, open, openOther } = await connect(args[0], { readOnly: true, log });
    const list = args[1] && playlistId(args[1]);
    await listen(createHub({ openHub: open, openList: list ? () => openOther(list) : open, openApp: openOther, playlists: () => ({ front: id, list: list || id }), queue, keep: 0, log }), port, log);
  } else if (command === 'front' && (server || args[0])) {
    const { id, db } = await connect(await pickPlaylist(server, 'hub', args[0]), { manual, log });
    const changed = await publishFront(db);
    await server?.refresh();
    log(changed ? `The front page is in the playlist, as ${db.rows(`site:${PAGE}`).length} songs.` : 'Already up to date.');
    await removeOld(db, { id, log });
  } else if (command === 'waiting') {
    log(listWaiting(await queue.waiting(), server ? '' : '"<playlist with the list>" '));
  } else if (command === 'review' && (server || args[0])) {
    if (server) {
      log(`Checking apps on ${process.env.HUB_SERVER}`);
      const days = await server.daysLeft();
      if (days < 30) log(days > 0 ? `The server's Spotify sign-in ends in ${days} days. Run "login" to renew it.` : `The server needs signing in to Spotify. Run "login".`);
    }
    const target = await pickPlaylist(server, 'apps', server ? undefined : args[0]);
    let waiting = await queue.waiting();
    if (!waiting.length) return log('Every app is checked.');
    // The playlist with the list stands for all of them.
    const app = args[server ? 0 : 1];
    if (app && playlistId(app) !== target) waiting = onlyApp(waiting, app);
    const connection = await connect(target, { manual, log });
    const terminal = createInterface({ input: process.stdin, output: process.stdout });
    try { await review({ ...connection, queue: { ...queue, waiting: () => waiting }, log, ask: (q) => terminal.question(q) }); } finally { terminal.close(); }
    await removeOld(connection.db, { id: connection.id, log });
  } else if (command === 'remove' && args[server ? 0 : 1]) {
    const app = playlistId(args.at(-1));
    // On a server this works at once. The rest only matters if the app is in the list too.
    const { listed = true } = await queue.remove(app) ?? {};
    log(`The app is off the hub, and that playlist can't be sent again. To undo that: node src/hub.mjs allow "${linkTo(app)}"`);
    if (!listed) return;
    const { id, db } = await connect(await pickPlaylist(server, 'apps', args[1] && args[0]), { manual, log });
    if (await db.delete(PREFIX + app)) await server?.refresh();
    await removeOld(db, { id, log });
  } else if (command === 'allow' && args[0]) {
    await queue.allow(playlistId(args[0]));
    log('That playlist can be sent to the hub again.');
  } else if (command === 'login' && args[0]) {
    const clientId = process.env.SPOTIFY_CLIENT_ID, playlist = playlistId(args[0]);
    if (!server) throw new Error('Set HUB_SERVER to the address of your hub first (see README.md).');
    if (!clientId) throw new Error('Set SPOTIFY_CLIENT_ID first (see README.md).');
    await server.check();
    const token = await authorize(clientId, log);
    await openWith(session(clientId, token))(playlist);
    await server.signIn({ clientId, playlist, refresh: token.refresh });
    log(`Done. ${process.env.HUB_SERVER} can read your playlists for 180 days, then run this again.`);
  } else if (command === 'apps' && args[0]) {
    if (!server) throw new Error('This is for a hub on a server. On this computer, give "serve" the second playlist.');
    const { apps } = await server.useApps(playlistId(args[0]));
    log(`The hub now keeps its list of apps in ${linkTo(playlistId(args[0]))}. There ${apps === 1 ? 'is 1 app' : `are ${apps} apps`} in it.`);
  } else {
    log(USAGE);
    process.exitCode = command ? 1 : 0;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).catch((e) => { console.error(`\n${e.message}`); process.exitCode = 1; });
}
