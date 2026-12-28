// The on-playlist format: an append-only log of writes, one or more rows each.
//
//   artist    key
//   title     a chunk of the value, as JSON text
//   album     "spodb2 <p|d> <write id> <chunk>/<chunks> <crc32>", chunks count from 1
//   duration  sequence number, the same for every row of a write
//
// Rows that say "spodb1" are the same, except that their chunks count from 0.
//
// Spotify silently cuts each text field at 200 UTF-8 bytes, so sizes are
// enforced here and the checksum covers the whole write. A write counts only
// once all its chunks are present and the checksum matches, which makes
// multi-row writes atomic for readers.
import { randomBytes } from 'node:crypto';
import { crc32 } from 'node:zlib';

export const FIELD_BYTES = 200;
/** Half a full playlist, so a new version fits next to the old one. */
export const MAX_CHUNKS = 5000;
const MAX_SEQ = 2 ** 31 - 1;
const META = /^spodb([12]) ([pd]) ([0-9a-f]{8}) (\d{1,4})\/(\d{1,4}) ([0-9a-f]{8})$/;

const checksum = (op, key, text) => crc32(JSON.stringify([op, key, text])).toString(16).padStart(8, '0');

export function checkKey(key) {
  if (typeof key !== 'string' || key === '') throw new Error('A key must be a non-empty string');
  if (!key.isWellFormed() || /\p{Cc}/u.test(key)) throw new Error('A key cannot contain control characters or broken Unicode');
  const size = Buffer.byteLength(key);
  if (size > FIELD_BYTES) throw new Error(`Key is ${size} bytes; the limit is ${FIELD_BYTES}`);
}

/** Splits on code points, so no chunk ends in half a character. */
export function chunk(text, limit = FIELD_BYTES) {
  const out = [];
  let current = '', size = 0;
  for (const ch of text) {
    const n = Buffer.byteLength(ch);
    if (size + n > limit) { out.push(current); current = ''; size = 0; }
    current += ch;
    size += n;
  }
  out.push(current);
  return out;
}

/** Rows for one write. Omit `value` to delete the key. */
export function encodeWrite({ key, value, seq, id = randomBytes(4).toString('hex') }) {
  checkKey(key);
  if (!Number.isInteger(seq) || seq < 0 || seq > MAX_SEQ) throw new Error('Sequence numbers are used up');
  const op = value === undefined ? 'd' : 'p';
  // A delete still needs a title, since an empty one is untested on Spotify.
  const text = op === 'd' ? 'deleted' : JSON.stringify(value);
  if (text === undefined) throw new Error('That value cannot be stored as JSON');
  const chunks = chunk(text);
  if (chunks.length > MAX_CHUNKS) {
    throw new Error(`Value needs ${chunks.length} rows; the limit is ${MAX_CHUNKS} (about ${MAX_CHUNKS * FIELD_BYTES / 1000} KB)`);
  }
  const crc = checksum(op, key, text);
  return {
    id,
    rows: chunks.map((title, i) => ({
      artist: key, album: `spodb2 ${op} ${id} ${i + 1}/${chunks.length} ${crc}`, title, duration: seq,
    })),
  };
}

/** Rebuilds the current state from playlist rows. Foreign rows are ignored. */
export function replay(rows) {
  const writes = new Map();
  let ownRows = 0;
  rows.forEach((row, position) => {
    const m = !row.malformed && row.album.match(META);
    if (!m) return;
    ownRows++;
    const [, format, op, id, number, total, crc] = m;
    const group = JSON.stringify([row.artist, row.album.replace(/ \d+\//, ' '), row.duration]);
    if (!writes.has(group)) {
      writes.set(group, { op, id, old: format === '1', key: row.artist, total: Number(total), crc, seq: row.duration, chunks: new Map(), at: new Map(), repeats: [] });
    }
    const w = writes.get(group);
    w.position = position;
    // A row pasted twice carries the same chunk, so repeats are harmless.
    const i = Number(number) - (format === '1' ? 0 : 1);
    if (w.at.has(i)) w.repeats.push(w.at.get(i));
    w.at.set(i, row.position ?? position);
    if (i >= 0 && i < w.total) w.chunks.set(i, row.title);
  });

  const latest = new Map();
  const complete = new Set();
  let maxSeq = -1, maxComplete = -1, broken = 0;
  for (const w of writes.values()) {
    maxSeq = Math.max(maxSeq, w.seq);
    const text = Array.from({ length: w.total }, (_, i) => w.chunks.get(i)).join('');
    if (w.total === 0 || w.chunks.size !== w.total || checksum(w.op, w.key, text) !== w.crc) { broken++; continue; }
    complete.add(w.id);
    w.complete = true;
    maxComplete = Math.max(maxComplete, w.seq);
    const best = latest.get(w.key);
    // Two writers can pick the same number; the later row then wins for everyone.
    if (!best || w.seq > best.seq || (w.seq === best.seq && w.position > best.position)) { w.text = text; latest.set(w.key, w); }
  }

  const data = new Map();
  let liveRows = 0;
  for (const w of latest.values()) {
    if (w.op === 'd') continue;
    data.set(w.key, JSON.parse(w.text));
    liveRows += w.total;
  }
  // Rows that can be removed without changing any value. A broken write newer
  // than every complete one may still be arriving, so it is left alone.
  const superseded = [], markers = [];
  for (const w of writes.values()) {
    const all = [...w.at.values(), ...w.repeats];
    if (latest.get(w.key) === w) {
      if (w.op === 'd') markers.push(...all);
      else superseded.push(...w.repeats);
    } else if (w.complete || w.seq < maxComplete) superseded.push(...all);
  }
  const garbage = { superseded: superseded.sort((a, b) => a - b), markers: markers.sort((a, b) => a - b) };

  return { data, latest, complete, maxSeq, garbage, stats: { keys: data.size, rows: ownRows, liveRows, deadRows: ownRows - liveRows, brokenWrites: broken } };
}
