import { SpoDB } from './db.mjs';
import { pasteWriter } from './paste.mjs';
import { READ, READ_WRITE, fetchPlaylistRows, fetchVersion, playlistId, removePositions, signIn } from './spotify.mjs';

/**
 * Signs in and loads the database in a playlist. `open()` reads it afresh, sharing
 * nothing. `openOther()` reads the one in any other playlist this account can see.
 */
export async function connect(target, { manual = false, readOnly = false, log = console.log } = {}) {
  const clientId = process.env.SPOTIFY_CLIENT_ID;
  if (!clientId) throw new Error('Set SPOTIFY_CLIENT_ID first (see README.md).');
  const id = playlistId(target);
  const token = await signIn(clientId, log, readOnly ? READ : READ_WRITE);
  const store = { read: async () => fetchPlaylistRows(await token(), id) };
  if (!readOnly) {
    Object.assign(store, {
      append: pasteWriter({ id, manual, log }),
      load: async () => fetchVersion(await token(), id),
      removeAt: async (positions, snapshot) => removePositions(await token(), id, positions, snapshot),
    });
  }
  const open = () => new SpoDB(store).refresh();
  const openOther = async (other, max) => new SpoDB({ read: async () => fetchPlaylistRows(await token(), other, fetch, max) }).refresh();
  return { id, db: await open(), open, openOther };
}
