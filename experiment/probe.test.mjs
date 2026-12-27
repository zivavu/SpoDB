import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  buildProbes, compare, fetchPlaylistRows, longestExactTitle, parseLocal, parseRows, playlistId, toLink, toUri,
} from './lib.mjs';
import { makeFiles, runSession } from './probe.mjs';

const probes = buildProbes('abcd');

/** Stands in for the desktop app: `accept` filters pastes, `mutate` alters stored rows. */
function fakeSpotify({ accept = () => true, mutate = (r) => r, copyOut = toLink } = {}) {
  let clip = '';
  const playlist = [];
  const log = [];
  return {
    playlist, log,
    io: {
      log: (s) => log.push(s),
      clip: { write: (t) => { clip = t; }, read: () => clip },
      ask: async (q) => {
        if (q.includes('Ctrl+V')) {
          const lines = clip.split('\n');
          if (accept(lines)) playlist.push(...lines.map(parseLocal).map(mutate));
        } else if (q.includes('Ctrl+C')) {
          if (playlist.length) clip = playlist.map(copyOut).join('\n');
        } else if (q.includes('playlist empty')) return 'y';
        return '';
      },
    },
  };
}
const session = (spotify) => runSession(spotify.io, { run: 'abcd', persist: () => {} });

test('every probe survives both text forms', () => {
  for (const render of [toUri, toLink]) {
    for (const p of probes) {
      const { raw, ...fields } = parseLocal(render(p.fields));
      assert.deepEqual(fields, p.fields, p.name);
    }
  }
});

test('plus means space, other links are ignored, bad rows are flagged', () => {
  assert.equal(parseLocal('spotify:local:a:b:c+d:1').title, 'c d');
  assert.equal(parseLocal('https://open.spotify.com/track/123'), null);
  assert.ok(parseLocal('spotify:local:a:b:c').malformed);
  assert.ok(parseLocal('spotify:local:a:b:%E0%A4%A:1').malformed);
});

test('a perfect client gives all exact', async () => {
  const state = await session(fakeSpotify());
  assert.equal(state.format, 'uri');
  assert.equal(state.attempted.length, probes.length);
  assert.ok(Object.values(state.clipboard).every((r) => r.status === 'exact'));
});

test('ignored pastes are missing, never a false pass', async () => {
  const s = fakeSpotify({ accept: () => false });
  const state = await session(s);
  assert.equal(state.format, null);
  assert.equal(state.clipboard['00'].status, 'missing');
  assert.match(s.log.at(-1), /files/);
});

test('falls back to links when URIs are ignored', async () => {
  const state = await session(fakeSpotify({ accept: (l) => l[0].startsWith('https:') }));
  assert.equal(state.format, 'link');
  assert.equal(state.clipboard['00'].status, 'exact');
});

test('one rejected row does not hide the rest of its batch', async () => {
  const state = await session(fakeSpotify({ accept: (lines) => lines.every((l) => l.length < 5000) }));
  const length = Object.values(state.clipboard).filter((r) => r.group === 'length');
  assert.deepEqual(length.filter((r) => r.status === 'missing').map((r) => r.name), [
    'title, 8192 ASCII chars', 'title, 1000 two-byte chars',
  ]);
  assert.equal(longestExactTitle(length, probes), 4096);
});

test('truncation, trimming, normalisation and deduplication are named', () => {
  const rows = probes.map((p) => ({
    ...p.fields, raw: 'x', title: p.fields.title.slice(0, 300).trim().normalize('NFC'),
  }));
  const { results } = compare('abcd', probes, rows);
  const notes = (name) => results.find((r) => r.name === name).notes.join();
  assert.match(notes('title, 512 ASCII chars'), /cut to 300 chars/);
  assert.match(notes('outer spaces'), /trimmed/);
  assert.match(notes('combining accent (NFD)'), /normalised/);
  assert.match(notes('same row twice'), /1 row\(s\) present, sent 2/);
  assert.equal(longestExactTitle(results, probes), 257);
});

test('rows from other runs are ignored and reordering is noticed', () => {
  const other = buildProbes('zzzz').map((p) => p.fields);
  assert.ok(compare('abcd', probes, other).results.every((r) => r.status === 'missing'));
  assert.equal(compare('abcd', probes, probes.map((p) => p.fields)).inOrder, true);
  assert.equal(compare('abcd', probes, probes.map((p) => p.fields).reverse()).inOrder, false);
});

test('API reader pages, skips null items and keeps the token on Spotify', async () => {
  const uri = toUri(probes[0].fields);
  const pages = {
    'https://api.spotify.com/v1/playlists/pl/items?limit=100': {
      items: [{ item: { uri, name: 'hello' } }, { item: null }, { item: { uri: 'spotify:track:1', name: 'x' } }],
      next: 'https://api.spotify.com/v1/playlists/pl/items?offset=100',
    },
    'https://api.spotify.com/v1/playlists/pl/items?offset=100': { items: [{ track: { uri, name: 'cut' } }], next: null },
  };
  const rows = await fetchPlaylistRows('t', 'pl', async (u) => ({ ok: true, json: async () => pages[u] }));
  assert.equal(rows.length, 2);
  assert.match(compare('abcd', [probes[0]], rows).results[0].notes.join(), /API name differs/);
  const evil = async () => ({ ok: true, json: async () => ({ items: [], next: 'https://example.com/' }) });
  await assert.rejects(fetchPlaylistRows('t', 'pl', evil), /Unexpected next-page host/);
});

test('playlist references', () => {
  const id = '37i9dQZF1DXcBWIGoYBM5M';
  for (const s of [id, `spotify:playlist:${id}`, `https://open.spotify.com/playlist/${id}?si=x`]) assert.equal(playlistId(s), id);
  assert.throws(() => playlistId('nope'));
});

test('generated MP3 tags hold the exact payload', { skip: spawnSync('ffmpeg', ['-version']).error && 'no ffmpeg' }, () => {
  const dir = mkdtempSync(join(tmpdir(), 'spodb-'));
  try {
    const made = makeFiles('abcd', dir);
    for (const p of made) {
      const r = spawnSync('ffprobe', ['-v', 'error', '-show_entries', 'format_tags', '-of', 'json', join(dir, `abcd-${p.id}.mp3`)], { encoding: 'utf8' });
      const tags = JSON.parse(r.stdout).format.tags;
      assert.equal(tags.title, p.fields.title, p.name);
      assert.equal(tags.artist, p.fields.artist, p.name);
      assert.equal(tags.album ?? '', p.fields.album, p.name);
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('parseRows copes with CRLF and blank lines', () => {
  assert.equal(parseRows(`${toUri(probes[0].fields)}\r\n\r\n${toLink(probes[1].fields)}\r\n`).length, 2);
});
