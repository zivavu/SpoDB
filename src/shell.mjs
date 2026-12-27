#!/usr/bin/env node
// Interactive SpoDB shell. See README.md.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { SpoDB } from './db.mjs';
import { pasteWriter } from './paste.mjs';
import { READ_WRITE, fetchPlaylistRows, fetchVersion, playlistId, removePositions, signIn } from './spotify.mjs';

const HELP = `  put <key> <value>   store JSON, or plain text if it is not valid JSON
  get <key>           read a value
  del <key>           delete a key
  scan [prefix]       list keys and values
  stats               row counts
  refresh             reload from Spotify
  compact             show how many dead rows can be removed
  compact yes         remove them for good (a backup is saved first)
  restore <file>      add back the rows of a backup that are missing
  exit`;

export function parseValue(text) {
  try { return JSON.parse(text); } catch { return text; }
}

/** Runs one command line; returns false to quit. */
export async function execute(db, line, log, { backup } = {}) {
  const [, command, rest] = line.trim().match(/^(\S*)\s*([\s\S]*)$/);
  switch (command) {
    case '': return true;
    case 'put': {
      const m = rest.match(/^(\S+)\s+([\s\S]+)$/);
      if (!m) { log('Usage: put <key> <value>'); return true; }
      const start = Date.now();
      await db.put(m[1], parseValue(m[2]));
      log(`Stored and confirmed by Spotify in ${((Date.now() - start) / 1000).toFixed(1)}s`);
      return true;
    }
    case 'get': log(db.has(rest) ? JSON.stringify(db.get(rest), null, 2) : '(not found)'); return true;
    case 'del': log(await db.delete(rest) ? 'Deleted' : '(not found)'); return true;
    case 'scan': {
      const found = db.scan(rest);
      for (const [k, v] of found) log(`${k} = ${JSON.stringify(v)}`);
      log(`${found.length} key(s)`);
      return true;
    }
    case 'stats': log(JSON.stringify(db.stats())); return true;
    case 'refresh': await db.refresh(); log(JSON.stringify(db.stats())); return true;
    case 'compact': {
      await db.refresh();
      const n = db.garbage();
      if (!n) log('Nothing to remove');
      else if (rest !== 'yes') log(`${n} dead row(s) can be removed. This cannot be undone. To go ahead: compact yes`);
      else log(`Removed ${await db.compact({ backup })} row(s)`);
      return true;
    }
    case 'restore': {
      if (!rest) { log('Usage: restore <file>'); return true; }
      const lines = readFileSync(rest, 'utf8').split(/\r?\n/).filter(Boolean);
      const added = await db.restore(lines);
      log(added ? `Restored ${added} row(s)` : 'Nothing is missing');
      return true;
    }
    case 'exit': case 'quit': return false;
    default: log(HELP); return true;
  }
}

/** One URI per line, so pasting the file into a playlist restores it. */
function saveBackup(id, uris) {
  const dir = fileURLToPath(new URL('../backups', import.meta.url));
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `${id}-${new Date().toISOString().replace(/[:.]/g, '-')}.txt`);
  writeFileSync(file, uris.filter(Boolean).join('\n'));
  console.log(`Backup: ${file}`);
}

async function main(args) {
  const manual = args.includes('--manual');
  const target = args.find((a) => !a.startsWith('--'));
  if (!target) throw new Error('Usage: node src/shell.mjs <playlist link> [--manual]');
  const clientId = process.env.SPOTIFY_CLIENT_ID;
  if (!clientId) throw new Error('Set SPOTIFY_CLIENT_ID first (see README.md).');
  const id = playlistId(target);
  const token = await signIn(clientId, console.log, READ_WRITE);
  const db = new SpoDB({
    read: async () => fetchPlaylistRows(await token(), id),
    append: pasteWriter({ id, manual, log: console.log }),
    load: async () => fetchVersion(await token(), id),
    removeAt: async (positions, snapshot) => removePositions(await token(), id, positions, snapshot),
  });
  await db.refresh();
  console.log(`Connected. ${JSON.stringify(db.stats())}\n${HELP}`);

  const rl = createInterface({ input: process.stdin, output: process.stdout, prompt: 'spodb> ' });
  rl.prompt();
  for await (const line of rl) {
    try {
      if (!(await execute(db, line, console.log, { backup: (uris) => saveBackup(id, uris) }))) break;
    } catch (e) { console.log(`Error: ${e.message}`); }
    rl.prompt();
  }
  rl.close();
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).catch((e) => { console.error(`\n${e.message}`); process.exitCode = 1; });
}
