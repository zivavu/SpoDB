// Removes what an update leaves behind, after saving a backup.
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const BACKUPS = fileURLToPath(new URL('../backups', import.meta.url));

/** One URI per line, so pasting the file into a playlist restores it. */
export function saveBackup(id, uris, log = console.log, dir = BACKUPS) {
   mkdirSync(dir, { recursive: true });
   const file = join(dir, `${id}-${new Date().toISOString().replace(/[:.]/g, '-')}.txt`);
   writeFileSync(file, uris.filter(Boolean).join('\n'));
   log(`Backup: ${file}`);
}

/**
 * Takes old copies out of the playlist once the new ones are in. The update has
 * worked by then, so trouble here is only reported. Options as in compact.mjs.
 */
export async function removeOld(db, { id, log, backup = (uris) => saveBackup(id, uris, log), ...options }) {
   const songs = (n) => `${n} old ${n === 1 ? 'song' : 'songs'}`;
   const n = db.garbage();
   if (!n) return;
   log(`Removing ${songs(n)} from the playlist. Don't edit it until this is done.`);
   try { log(`Removed ${songs(await db.compact({ backup, ...options }))}.`); } catch (e) {
      log(`The new version is in the playlist, but some old songs may still be there too. ${e.message}`);
   }
}
