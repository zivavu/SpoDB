// Talks to a hub that runs on a server. Both sides know HUB_KEY.
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

const digest = (text) => createHash('sha256').update(String(text)).digest();
export const same = (a, b) => timingSafeEqual(digest(a), digest(b));
/** Shows that a server knows the key, without giving it away. */
export const prove = (key, nonce) => createHmac('sha256', key).update(`SpoDB hub ${nonce}`).digest('hex');

export function checkKey(key) {
  if (!key || key.length < 32) throw new Error('Set HUB_KEY to at least 32 random characters (see README.md).');
  return key;
}

export function remoteHub(address, key, fetchImpl = fetch) {
  checkKey(key);
  const base = URL.parse(address);
  const local = ['127.0.0.1', 'localhost'].includes(base?.hostname);
  if (!base || !(base.protocol === 'https:' || (local && base.protocol === 'http:'))) throw new Error('HUB_SERVER has to be an https address.');

  const post = async (path, value, headers = {}) => {
    let res;
    try {
      res = await fetchImpl(new URL(`/api/admin/${path}`, base), { method: 'POST', body: JSON.stringify(value ?? {}), headers, redirect: 'error' });
    } catch (e) { throw new Error(`${base.host} isn't answering (${e.cause?.code ?? e.message}).`); }
    const reply = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(`${base.host} answered: ${reply.error ?? res.status}`);
    return reply;
  };
  let checked;
  /** The key and the sign-in must not go to whoever else might have this address. */
  const check = () => checked ??= (async () => {
    const nonce = randomBytes(16).toString('hex');
    const reply = await post('prove', { nonce }).catch((e) => { if (/isn't answering/.test(e.message)) throw e; return {}; });
    if (!same(reply.proof ?? '', prove(key, nonce))) throw new Error(`${base.host} doesn't have the same HUB_KEY, so nothing was sent to it. Check HUB_SERVER and HUB_KEY.`);
  })();
  const ask = async (path, value) => { await check(); return post(path, value, { Authorization: `Bearer ${key}` }); };

  return {
    check,
    signIn: (value) => ask('signin', value),
    refresh: () => ask('refresh'),
    /** { daysLeft, hub, apps }: the last two are playlists. */
    status: () => ask('status'),
    daysLeft: async () => (await ask('status')).daysLeft,
    useApps: (playlist) => ask('apps', { playlist }),
    queue: {
      waiting: async () => (await ask('waiting')).waiting,
      settle: ({ id, version }) => ask('settle', { id, version }),
      remove: (id) => ask('remove', { id }),
      allow: (id) => ask('allow', { id }),
    },
  };
}
