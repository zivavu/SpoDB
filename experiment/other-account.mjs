#!/usr/bin/env node
// Can one account read SpoDB rows in a public playlist that belongs to another?
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { clipboard } from '../src/clipboard.mjs';
import { encodeWrite, replay } from '../src/log.mjs';
import { fetchPlaylistRows, playlistId, request, signIn } from '../src/spotify.mjs';
import { toUri } from '../src/uri.mjs';

const FILE = join(dirname(fileURLToPath(import.meta.url)), 'results', 'other-account-rows.txt');

// Always the same rows, so checking needs nothing from the run that made them.
const VALUES = { 'hub:hello': 'Zażółć gęślą jaźń 🎵', 'hub:page': `<h1>${'It works! '.repeat(70)}</h1>` };
export const testRows = () => Object.entries(VALUES)
  .flatMap(([key, value], i) => encodeWrite({ key, value, seq: i + 1, id: `0000000${i}` }).rows);

/** Returns { ok, message }. `ok` is null when the setup does not test anything. */
export async function check(token, id, fetchImpl = fetch) {
  const get = (path) => request(token, `https://api.spotify.com/v1/${path}`, fetchImpl);
  const me = await get('me');
  let playlist;
  try { playlist = await get(`playlists/${id}?fields=name,public,collaborative,owner(id)`); } catch (e) {
    if (e.status === 404) return { ok: null, message: 'Spotify cannot find that playlist. Check the link, and that the playlist is public.' };
    throw e;
  }
  if (!playlist.owner?.id) return { ok: null, message: 'Spotify did not say who owns this playlist, so the result would prove nothing.' };
  if (playlist.owner.id === me.id) return { ok: null, message: 'This playlist is your own. Use one that belongs to another account.' };
  if (playlist.collaborative) return { ok: null, message: 'This playlist is collaborative. Turn that off, since a hub would not be a collaborator.' };

  let rows;
  try { rows = await fetchPlaylistRows(token, id, fetchImpl); } catch (e) {
    if (e.status !== 403 && e.status !== 404) throw e;
    return { ok: false, message: `Spotify shows the playlist but refuses to list its songs, so a hub cannot work this way.\n${e.message}` };
  }
  const expected = testRows().length;
  if (!rows.length) return { ok: false, message: 'Spotify lists no local files here. If the other account can see the rows in the playlist, Spotify hides them from you.' };
  const { data } = replay(rows);
  const bad = Object.keys(VALUES).filter((key) => data.get(key) !== VALUES[key]);
  if (bad.length) return { ok: false, message: `Found ${rows.length} local file(s) of ${expected}, but could not read back: ${bad.join(', ')}. Check that all rows were pasted.` };
  return { ok: true, message: `It works: all ${expected} rows came back intact from another account's playlist.` };
}

async function main([command, target]) {
  if (command === 'rows') {
    const text = testRows().map(toUri).join('\n');
    mkdirSync(dirname(FILE), { recursive: true });
    writeFileSync(FILE, text);
    clipboard.write(text);
    console.log(`${testRows().length} rows are on your clipboard and in ${FILE}\nPaste them into an empty public playlist on the other account, then run:\n  node experiment/other-account.mjs check <playlist link>`);
  } else if (command === 'check' && target) {
    const clientId = process.env.SPOTIFY_CLIENT_ID;
    if (!clientId) throw new Error('Set SPOTIFY_CLIENT_ID first (see experiment/README.md).');
    const id = playlistId(target);
    const { ok, message } = await check(await (await signIn(clientId, console.log))(), id);
    console.log(`${ok === null ? 'NOT TESTED' : ok ? 'OK' : 'FAILED'}  ${message}`);
    if (!ok) process.exitCode = 1;
  } else {
    console.log('Usage:\n  node experiment/other-account.mjs rows\n  node experiment/other-account.mjs check <playlist link>');
    process.exitCode = command ? 1 : 0;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).catch((e) => { console.error(`\n${e.message}`); process.exitCode = 1; });
}
