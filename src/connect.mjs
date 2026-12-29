import { fileURLToPath } from 'node:url';
import { SpoDB } from './db.mjs';
import { pasteWriter } from './paste.mjs';
import { READ, READ_WRITE, countItems, fetchPlaylistRows, fetchVersion, playlistId, removePositions, signIn } from './spotify.mjs';

/** Settings can be in a file called .env next to the README. */
export function loadEnv() {
  try { process.loadEnvFile(fileURLToPath(new URL('../.env', import.meta.url))); } catch (e) { if (e.code !== 'ENOENT') throw e; }
}

/** Reads the database in any playlist that the account behind `token` can see. */
export const openWith = (token) => async (id, max) => new SpoDB({ read: async () => fetchPlaylistRows(await token(), id, fetch, max) }).refresh();

/**
 * Signs in and loads the database in a playlist. `open()` reads it afresh, sharing
 * nothing. `openOther()` reads the one in any other playlist this account can see.
 */
export async function connect(target, { manual = false, readOnly = false, log = console.log } = {}) {
  loadEnv();
  const clientId = process.env.SPOTIFY_CLIENT_ID;
  if (!clientId) throw new Error('Set SPOTIFY_CLIENT_ID first (see README.md).');
  const id = playlistId(target);
  const token = await signIn(clientId, log, readOnly ? READ : READ_WRITE);
  const store = { read: async () => fetchPlaylistRows(await token(), id) };
  if (!readOnly) {
    Object.assign(store, {
      append: pasteWriter({ id, manual, log }),
      count: async () => countItems(await token(), id),
      load: async () => fetchVersion(await token(), id),
      removeAt: async (positions, snapshot) => removePositions(await token(), id, positions, snapshot),
    });
  }
  const open = () => new SpoDB(store).refresh();
  return { id, db: await open(), open, openOther: openWith(token) };
}
