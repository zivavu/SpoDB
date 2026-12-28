#!/usr/bin/env node
// Runs the hub on a server. The owner signs it in and reviews apps from their own
// computer, through /api/admin/, which needs HUB_KEY.
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { openWith } from './connect.mjs';
import { problem } from './grab.mjs';
import { body, createHub, fileQueue, listApps, listen } from './hub.mjs';
import { checkKey, prove, same } from './remote.mjs';
import { session } from './spotify.mjs';

const DAY = 86_400_000;
/** How long Spotify lets a sign-in last. */
const SIGN_IN_DAYS = 180;
/** Long enough to spare the Spotify quota on a hub that is always on. KEEP_SECONDS changes it. */
const KEEP_MS = 5 * 60_000;

/** `folder` has to survive restarts. It holds the queue and the Spotify sign-in. */
export function createHost({ key, folder, addressOf, renew, open = openWith, log = () => {}, now = Date.now, ...options }) {
  checkKey(key);
  mkdirSync(folder, { recursive: true });
  const file = join(folder, 'signin.json');
  const queue = fileQueue(join(folder, 'queue.jsonl'));

  let current;
  const store = (saved) => {
    writeFileSync(`${file}.new`, JSON.stringify(saved), { mode: 0o600 });
    renameSync(`${file}.new`, file);
  };
  /** { saved, read }: a sign-in, and a way to read playlists with it. */
  const start = (saved) => {
    const mine = { saved };
    const token = session(saved.clientId, { refresh: saved.refresh, renewAt: 0 }, {
      renew, now, save: ({ refresh }) => { saved.refresh = refresh; if (current === mine) store(saved); },
    });
    mine.read = open(async () => {
      try { return await token(); } catch (e) {
        if (e.ended && current === mine && !mine.ended) { mine.ended = true; log('The Spotify sign-in has ended. Run "node src/hub.mjs login" on your computer.'); }
        throw e;
      }
    });
    return mine;
  };
  try { current = start(JSON.parse(readFileSync(file, 'utf8'))); } catch (e) {
    if (e.code !== 'ENOENT') throw e;
    log('Not signed in to Spotify yet. Run "node src/hub.mjs login" on your computer.');
  }
  const ready = () => { if (!current) throw problem(503, "This hub isn't set up yet."); return current; };

  /** Where the list of apps is. */
  const listOf = (saved) => saved?.apps ?? saved?.playlist;
  const hub = createHub({
    openHub: () => ready().read(ready().saved.playlist), openList: () => ready().read(listOf(ready().saved)), openApp: (id, max) => ready().read(id, max),
    playlists: () => ({ front: ready().saved.playlist, list: listOf(ready().saved) }),
    queue, addressOf, keep: KEEP_MS, log, now, ...options,
  });

  /** The next visit tries again if this fails. */
  const reload = async (id) => { try { await hub.refresh(id); } catch (e) { log(e.message); } };

  const actions = {
    async signin({ clientId, playlist, refresh }) {
      if (![clientId, playlist, refresh].every((v) => typeof v === 'string' && v)) throw problem(400, 'Something is missing from the sign-in.');
      const next = start({ clientId, playlist, refresh, apps: current?.saved.apps, since: now() });
      try { await next.read(playlist); } catch (e) { throw problem(502, `Spotify refused the sign-in. ${e.message}`); }
      store(next.saved);
      current = next;
      await reload();
      log('Signed in to Spotify.');
    },
    async apps({ playlist }) {
      if (typeof playlist !== 'string' || !/^\w+$/.test(playlist)) throw problem(400, 'Which playlist?');
      const mine = ready();
      let db;
      try { db = await mine.read(playlist); } catch (e) { throw problem(502, `The hub can't read that playlist. ${e.message}`); }
      if (current !== mine) throw problem(409, 'The hub was signed in again just now. Try once more.');
      mine.saved.apps = playlist;
      store(mine.saved);
      await reload();
      log(`The list of apps is now in ${playlist}.`);
      return { apps: listApps(db).length };
    },
    status: () => ({ hub: current?.saved.playlist, apps: listOf(current?.saved), daysLeft: !current || current.ended ? 0 : Math.max(0, Math.ceil(SIGN_IN_DAYS - (now() - current.saved.since) / DAY)) }),
    waiting: () => ({ waiting: queue.waiting() }),
    async settle({ id, version }) {
      if (typeof id !== 'string' || typeof version !== 'string') throw problem(400, 'Which app?');
      await queue.settle({ id, version });
      await reload(id);
    },
    /** Tells whether the app is in the list in the playlist too, which only the owner can change. */
    async remove({ id }) {
      if (typeof id !== 'string' || !/^\w+$/.test(id)) throw problem(400, 'Which app?');
      const listed = await hub.has(id).catch(() => true);
      if (!listed && !queue.waiting().some((a) => a.id === id)) throw problem(404, 'That app is not on the hub.');
      await queue.remove(id);
      log(`Removed ${id}.`);
      return { listed };
    },
    async allow({ id }) {
      if (typeof id !== 'string' || !queue.removed().has(id)) throw problem(404, "That app wasn't removed.");
      await queue.allow(id);
    },
    refresh: () => reload(),
  };

  async function admin(req, res, action) {
    const send = (status, value) => {
      res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...(status === 413 && { Connection: 'close' }) });
      res.end(JSON.stringify(value));
    };
    try {
      if (req.method !== 'POST') throw problem(404, "There's nothing at this address.");
      if (action !== 'prove' && !same(req.headers.authorization ?? '', `Bearer ${key}`)) throw problem(403, 'Wrong key.');
      if (action !== 'prove' && !Object.hasOwn(actions, action)) throw problem(404, "There's nothing at this address.");
      let input;
      try { input = JSON.parse(await body(req, 10_000)) ?? {}; } catch (e) { throw e.visible ? problem(413, 'Too long.') : problem(400, 'Not JSON.'); }
      if (action === 'prove') return send(200, { proof: prove(key, String(input.nonce)) });
      send(200, (await actions[action](input)) ?? {});
    } catch (e) {
      if (!e.visible) log(`${action}: ${e.message}`);
      send(e.visible ? e.status : 502, { error: e.message });
    }
  }
  return (req, res) => {
    const action = req.url.match(/^\/api\/admin\/([a-z]*)$/)?.[1];
    if (action === undefined) return hub(req, res);
    admin(req, res, action).catch((e) => { log(e.message); res.destroy(); });
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    // The host's proxy puts the visitor's address in a header.
    const header = process.env.VISITOR_HEADER?.toLowerCase();
    const seconds = Number(process.env.KEEP_SECONDS || NaN);
    const server = await listen(createHost({
      key: process.env.HUB_KEY, folder: process.env.DATA_DIR ?? 'hub-data', log: console.log,
      addressOf: (req) => (header && req.headers[header]) || req.socket.remoteAddress,
      ...(seconds >= 0 && { keep: seconds * 1000 }),
    }), Number(process.env.PORT ?? 8080), console.log);
    for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => { server.close(() => process.exit()); server.closeIdleConnections(); setTimeout(() => process.exit(), 3000).unref(); });
  } catch (e) { console.error(e.message); process.exitCode = 1; }
}
