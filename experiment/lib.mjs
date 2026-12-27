// Pure logic for the SpoDB feasibility probe: URI codec, probe set, comparison.

export { parseLocal, parseRows, toLink, toUri } from '../src/uri.mjs';
export { fetchPlaylistRows, playlistId } from '../src/spotify.mjs';

export const GROUPS = ['smoke', 'text', 'length', 'fields', 'duplicate'];

// ---------------------------------------------------------------- probe set

// Non-repeating filler, so a cut or a dropped chunk is always detectable.
export function filler(length, seed = 1) {
  const abc = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  let x = (seed * 2654435761) >>> 0 || 1;
  let out = '';
  while (out.length < length) {
    x ^= x << 13; x >>>= 0;
    x ^= x >>> 17;
    x ^= x << 5; x >>>= 0;
    out += abc[x % abc.length];
  }
  return out;
}

const LENGTHS = [64, 128, 200, 255, 256, 257, 512, 1000, 1024, 2048, 4096, 8192];

const SPECS = [
  { group: 'smoke', name: 'plain ASCII', title: 'hello' },

  { group: 'text', name: 'Polish letters', title: 'Zażółć gęślą jaźń' },
  { group: 'text', name: 'CJK', title: '日本語のテスト' },
  { group: 'text', name: 'emoji', title: '🎵💾👩‍💻🇵🇱' },
  { group: 'text', name: 'right-to-left', title: 'שלום مرحبا' },
  { group: 'text', name: 'composed accent (NFC)', title: 'caf\u00e9' },
  { group: 'text', name: 'combining accent (NFD)', title: 'cafe\u0301' },
  { group: 'text', name: 'zero-width characters', title: 'a\u200bb\u200dc' },
  { group: 'text', name: 'JSON', title: '{"id":1,"tags":["a","b"],"ok":true}' },
  { group: 'text', name: 'base64 symbols', title: 'ab+/cd==' },
  { group: 'text', name: 'URI delimiters', title: 'a:b/c?d#e&f=g%h%20i' },
  { group: 'text', name: 'quotes and brackets', title: `"a" 'b' <c> \\d\\ | e` },
  { group: 'text', name: 'double space inside', title: 'a  b' },
  { group: 'text', name: 'outer spaces', title: ' a ' },
  { group: 'text', name: 'tab', title: 'a\tb' },
  { group: 'text', name: 'newline', title: 'a\nb' },

  ...LENGTHS.map((n) => ({ group: 'length', name: `title, ${n} ASCII chars`, title: filler(n, n) })),
  // 1 char = 2 UTF-8 bytes: tells a byte limit apart from a character limit.
  { group: 'length', name: 'title, 1000 two-byte chars', title: 'ąćęłńóśźż'.repeat(112).slice(0, 1000) },

  { group: 'fields', name: 'artist +1024 chars', title: 'x', artistPad: 1024 },
  { group: 'fields', name: 'album 1024 chars', title: 'x', album: filler(1024, 7) },
  { group: 'fields', name: 'empty album', title: 'x', album: '' },
  ...[0, 1, 65535, 2 ** 31 - 1, 2 ** 32].map((d) => ({
    group: 'fields', name: `duration ${d}`, title: 'x', duration: d, durationProbe: true,
  })),

  { group: 'duplicate', name: 'same row twice', title: 'twin', copies: 2 },
];

/** The same run id always gives the same probes, so any later check can rebuild them. */
export function buildProbes(run) {
  return SPECS.map((spec, i) => {
    const id = String(i).padStart(2, '0');
    const tag = `spodb-${run}-${id}`;
    return {
      id,
      group: spec.group,
      name: spec.name,
      copies: spec.copies ?? 1,
      durationProbe: spec.durationProbe ?? false,
      fields: {
        artist: spec.artistPad ? `${tag}-${filler(spec.artistPad, 5)}` : tag,
        album: spec.album ?? 'spodb-probe',
        title: spec.title,
        duration: spec.duration ?? 100 + i,
      },
    };
  });
}

export const newRunId = () => Math.random().toString(36).slice(2, 6).padEnd(4, '0');

// --------------------------------------------------------------- comparison

function compareField(expected, got) {
  if (expected === got) return null;
  if (typeof expected === 'string' && typeof got === 'string') {
    if (got.length < expected.length && expected.startsWith(got)) {
      return `cut to ${got.length} chars / ${Buffer.byteLength(got)} bytes (sent ${expected.length} / ${Buffer.byteLength(expected)})`;
    }
    if (got === expected.trim()) return 'outer whitespace trimmed';
    if (got.normalize('NFC') === expected.normalize('NFC')) return 'Unicode normalised';
  }
  const show = (v) => { const s = JSON.stringify(v); return s.length > 60 ? `${s.slice(0, 57)}...` : s; };
  return `sent ${show(expected)}, got ${show(got)}`;
}

/**
 * Matches received rows to probes through the id carried in the artist field.
 * status: exact | changed | missing
 */
export function compare(run, probes, rows, { ignoreDuration = false } = {}) {
  const byId = new Map();
  const malformed = [];
  for (const row of rows) {
    if (row.malformed) { malformed.push(row); continue; }
    const m = row.artist.match(/^spodb-([a-z0-9]{4})-(\d\d)/);
    if (!m || m[1] !== run) continue;
    if (!byId.has(m[2])) byId.set(m[2], []);
    byId.get(m[2]).push(row);
  }

  const results = probes.map((p) => {
    const got = byId.get(p.id) ?? [];
    if (got.length === 0) return { id: p.id, group: p.group, name: p.name, status: 'missing', notes: [], raw: [] };
    const notes = new Set();
    for (const row of got) {
      for (const f of ['artist', 'album', 'title', 'duration']) {
        if (f === 'duration' && ignoreDuration) continue;
        const diff = compareField(p.fields[f], row[f]);
        if (diff) notes.add(`${f}: ${diff}`);
      }
      // Only API rows carry this: the display name can differ from the URI.
      if (row.apiName !== undefined && row.apiName !== row.title) {
        notes.add(`API name differs from URI title: ${compareField(row.title, row.apiName)}`);
      }
    }
    if (got.length !== p.copies) notes.add(`${got.length} row(s) present, sent ${p.copies}`);
    return {
      id: p.id, group: p.group, name: p.name,
      status: notes.size ? 'changed' : 'exact',
      notes: [...notes], raw: got.map((r) => r.raw),
    };
  });

  const sent = probes.map((p) => p.id);
  const seen = [...byId.keys()].filter((id) => sent.includes(id));
  const inOrder = seen.length < 2 ? null : seen.every((id, i) => i === 0 || sent.indexOf(seen[i - 1]) < sent.indexOf(id));
  return { results, inOrder, malformed: malformed.map((r) => ({ raw: r.raw, why: r.malformed })) };
}

/** Longest title that came back intact, or null. */
export function longestExactTitle(results, probes) {
  const ok = new Set(results.filter((r) => r.group === 'length' && r.status === 'exact').map((r) => r.id));
  const sizes = probes.filter((p) => ok.has(p.id)).map((p) => p.fields.title.length);
  return sizes.length ? Math.max(...sizes) : null;
}

// --------------------------------------------------------- tagged audio files

/** ffmpeg metadata file; avoids command-line length and quoting problems. */
export function ffmetadata({ artist, album, title }) {
  const esc = (s) => s.replace(/[\\=;#\n]/g, '\\$&');
  return `;FFMETADATA1\nartist=${esc(artist)}\nalbum=${esc(album)}\ntitle=${esc(title)}\n`;
}
