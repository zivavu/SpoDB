// Removes rows the store no longer needs. Local files can only be removed by
// position, and Spotify applies positions to the latest playlist version, so a
// surprise edit could make us remove the wrong row. Hence: back up first, try a
// single row, and check the whole playlist after every request.
import { replay } from './log.mjs';

const BATCH = 100;
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

/** Positions that can go now. Delete markers wait until the values they hide are gone. */
function removable(rows) {
  const { superseded, markers } = replay(rows).garbage;
  return superseded.length ? superseded : markers;
}

/** Prefer a row between two other dead rows: an off-by-one would then be harmless. */
function trialRow(positions) {
  const dead = new Set(positions);
  return positions.find((p) => dead.has(p - 1) && dead.has(p + 1)) ?? positions[0];
}

/**
 * store.load()                      -> { uris, rows, snapshot }; uris has every playlist item
 * store.removeAt(positions, snap)   -> removes items
 * backup(uris)                      -> called once, before anything is removed
 */
export async function compact({ load, removeAt }, { backup, tries = 6, interval = 1000 }) {
  let view = await load();
  let removed = 0;
  for (;;) {
    const positions = removable(view.rows);
    if (!positions.length) return removed;
    if (removed === 0) await backup(view.uris);
    const batch = removed === 0 ? [trialRow(positions)] : positions.slice(0, BATCH);

    const gone = new Set(batch);
    const expected = view.uris.filter((_, i) => !gone.has(i));
    await removeAt(batch, view.snapshot);

    // Rows appended meanwhile are fine; anything else unexpected is not.
    for (let i = 0; ; i++) {
      view = await load();
      if (view.uris.length >= expected.length && expected.every((uri, k) => uri === view.uris[k])) break;
      if (i + 1 >= tries) {
        throw new Error('Stopped: the playlist does not look as expected after a removal. Compare it with the backup before going on.');
      }
      await wait(interval);
    }
    removed += batch.length;
  }
}
