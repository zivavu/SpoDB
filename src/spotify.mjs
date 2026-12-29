// Spotify Web API: sign-in and reading playlists.
import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import { parseLocal } from './uri.mjs';

const API = 'https://api.spotify.com';
const REDIRECT = 'http://127.0.0.1:8888/callback';

export const READ = ['playlist-read-private'];
export const READ_WRITE = [...READ, 'playlist-modify-public', 'playlist-modify-private'];

export function playlistId(input) {
  const m = input.match(/playlist[/:]([A-Za-z0-9]+)/) ?? input.match(/^([A-Za-z0-9]{10,})$/);
  if (!m) throw new Error(`Not a playlist link, URI or id: ${input}`);
  return m[1];
}

export async function request(token, url, fetchImpl = fetch, options = {}) {
  // The token must only ever go to Spotify, whatever "next" says.
  if (new URL(url).origin !== API) throw new Error(`Unexpected next-page host: ${url}`);
  const res = await fetchImpl(url, { ...options, headers: { ...options.headers, Authorization: `Bearer ${token}` } });
  if (!res.ok) {
    const retry = res.headers?.get?.('retry-after');
    const message = `Spotify API ${res.status}${retry ? ` (retry after ${retry}s)` : ''}: ${await res.text()}`;
    throw Object.assign(new Error(message), { status: res.status, retryAfter: Number(retry) || 0 });
  }
  return res.json();
}

/** How many pages of one playlist to ask for at a time. */
const AT_ONCE = 8;

/**
 * The whole playlist. `uris` has one entry per item, so its indexes are playlist
 * positions; `rows` has only the local files, each with its position. Gives up on
 * playlists with more than `max` items.
 */
export async function fetchPlaylist(token, id, fetchImpl = fetch, max = Infinity) {
  const address = `${API}/v1/playlists/${id}/items`;
  const pages = [await request(token, `${address}?limit=100`, fetchImpl)];
  const { total, items } = pages[0];
  if (total > max) throw Object.assign(new Error(`The playlist has ${total} items; the limit is ${max}`), { tooLong: true });
  // The first page tells how many more there are, so they don't have to wait for each other.
  if (pages[0].next && items.length && total > items.length) {
    const count = Math.ceil(total / items.length);
    let next = 1, failed = false;
    await Promise.all(Array.from({ length: AT_ONCE }, async () => {
      while (next < count && !failed) {
        const n = next++;
        try { pages[n] = await request(token, `${address}?limit=${items.length}&offset=${n * items.length}`, fetchImpl); } catch (e) { failed = true; throw e; }
      }
    }));
  }
  // Songs that were added in the meantime.
  for (let url = pages.at(-1).next; url; url = pages.at(-1).next) pages.push(await request(token, url, fetchImpl));

  const uris = [], rows = [];
  for (const entry of pages.flatMap((page) => page.items)) {
    const item = entry.item ?? entry.track;
    const position = uris.push(item?.uri ?? null) - 1;
    const row = item?.uri && parseLocal(item.uri);
    if (row) rows.push({ ...row, apiName: item.name, position });
  }
  return { uris, rows };
}

/** How many items a playlist has, without reading them. */
export const countItems = async (token, id, fetchImpl = fetch) => (await request(token, `${API}/v1/playlists/${id}/items?limit=1`, fetchImpl)).total;

export const fetchPlaylistRows = async (...args) => (await fetchPlaylist(...args)).rows;

/** The playlist together with the version it was read at. */
export async function fetchVersion(token, id, fetchImpl = fetch) {
  const version = async () => (await request(token, `${API}/v1/playlists/${id}?fields=snapshot_id`, fetchImpl)).snapshot_id;
  for (let i = 0; i < 3; i++) {
    const snapshot = await version();
    const playlist = await fetchPlaylist(token, id, fetchImpl);
    if (snapshot && await version() === snapshot) return { ...playlist, snapshot };
  }
  throw new Error('The playlist kept changing while it was being read. Try again later.');
}

/** Spotify's docs say local files are removed "by positions" but do not show the body. */
export function removePositions(token, id, positions, snapshot, fetchImpl = fetch) {
  return request(token, `${API}/v1/playlists/${id}/items`, fetchImpl, {
    method: 'DELETE',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ positions, snapshot_id: snapshot }),
  });
}

/**
 * Signs in for the given scopes. Returns a function giving a valid access token.
 * Tokens stay in memory and are never saved.
 */
export const signIn = async (clientId, log, scopes) => session(clientId, await authorize(clientId, log, scopes));

/** PKCE sign-in in the browser. Returns { access, refresh, renewAt }. */
export async function authorize(clientId, log, scopes = READ) {
  const verifier = randomBytes(64).toString('base64url');
  const state = randomBytes(16).toString('hex');
  const auth = new URL('https://accounts.spotify.com/authorize');
  auth.search = new URLSearchParams({
    client_id: clientId, response_type: 'code', redirect_uri: REDIRECT, state,
    scope: scopes.join(' '), code_challenge_method: 'S256',
    code_challenge: createHash('sha256').update(verifier).digest('base64url'),
  });

  const code = await new Promise((resolve, reject) => {
    const server = createServer((req, res) => {
      const url = new URL(req.url, REDIRECT);
      if (url.pathname !== '/callback') return void res.writeHead(404).end();
      if (url.searchParams.get('state') !== state) return void res.writeHead(400).end('State mismatch');
      res.writeHead(200, { 'Content-Type': 'text/plain', Connection: 'close' }).end('Done. You can close this tab.');
      server.close();
      clearTimeout(timer);
      const c = url.searchParams.get('code');
      if (c) resolve(c);
      else reject(new Error(`Sign-in failed: ${url.searchParams.get('error')}`));
    });
    const timer = setTimeout(() => { server.close(); reject(new Error('Sign-in timed out after 5 minutes')); }, 300_000);
    server.on('error', (e) => { clearTimeout(timer); reject(e); });
    server.listen(8888, '127.0.0.1', () => {
      log(`Approve ${scopes.some((s) => s.includes('modify')) ? 'read and edit' : 'read'} access to your playlists in your browser. If it did not open, visit:\n${auth}\n`);
      spawn('rundll32', ['url.dll,FileProtocolHandler', auth.href], { stdio: 'ignore' }).on('error', () => {});
    });
  });

  return requestToken({
    grant_type: 'authorization_code', code, redirect_uri: REDIRECT, client_id: clientId, code_verifier: verifier,
  });
}

/**
 * A function giving a valid access token, renewed as needed. Spotify can replace the
 * refresh token at every renewal, and the old one stops working, so `save` gets each
 * new one and two renewals never run at once.
 */
export function session(clientId, token, { save = () => {}, renew = requestToken, now = Date.now } = {}) {
  let renewing, ended;
  return async () => {
    if (ended) throw ended;
    if (now() <= token.renewAt) return token.access;
    renewing ??= (async () => {
      try {
        const next = await renew({ grant_type: 'refresh_token', refresh_token: token.refresh, client_id: clientId });
        token = { ...next, refresh: next.refresh ?? token.refresh };
        await save(token);
        return token.access;
      } catch (e) {
        if (e.ended) ended = e;
        throw e;
      } finally { renewing = undefined; }
    })();
    return renewing;
  };
}

async function requestToken(params) {
  const res = await fetch('https://accounts.spotify.com/api/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(params),
  });
  if (!res.ok) {
    const text = await res.text();
    throw Object.assign(new Error(`Token request failed (${res.status}): ${text}`), {
      ended: res.status === 400 && text.includes('invalid_grant'), retryAfter: Number(res.headers.get('retry-after')) || 0,
    });
  }
  const t = await res.json();
  return { access: t.access_token, refresh: t.refresh_token, renewAt: Date.now() + (t.expires_in - 60) * 1000 };
}
