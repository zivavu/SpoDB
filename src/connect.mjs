import { SpoDB } from './db.mjs';
import { pasteWriter } from './paste.mjs';
import { READ, READ_WRITE, fetchPlaylistRows, fetchSnapshot, fetchVersion, playlistId, removePositions, signIn } from './spotify.mjs';

/** Signs in and loads the database in a playlist. */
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
  const db = await new SpoDB(store).refresh();
  return { id, db, snapshot: async () => fetchSnapshot(await token(), id) };
}
