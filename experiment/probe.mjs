#!/usr/bin/env node
// SpoDB feasibility probe. See README.md.
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  GROUPS, buildProbes, compare, fetchPlaylistRows, ffmetadata, longestExactTitle,
  newRunId, parseRows, playlistId, toLink, toUri,
} from './lib.mjs';
import { clipboard } from '../src/clipboard.mjs';
import { signIn } from '../src/spotify.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const RESULTS = join(HERE, 'results');
const AUDIO = join(HERE, 'audio');

// ----------------------------------------------------------------- storage

function save(state) {
  mkdirSync(RESULTS, { recursive: true });
  const file = join(RESULTS, `${state.run}.json`);
  writeFileSync(file, JSON.stringify(state, null, 2));
  return file;
}

function loadLatest() {
  const files = existsSync(RESULTS) ? readdirSync(RESULTS).filter((f) => f.endsWith('.json')) : [];
  if (!files.length) throw new Error('No previous run found. Start with: node experiment/probe.mjs run');
  files.sort((a, b) => statSync(join(RESULTS, b)).mtimeMs - statSync(join(RESULTS, a)).mtimeMs);
  return JSON.parse(readFileSync(join(RESULTS, files[0]), 'utf8'));
}

// --------------------------------------------------------------- reporting

function report({ results, inOrder, malformed }, log) {
  const mark = { exact: 'OK     ', changed: 'CHANGED', missing: 'MISSING' };
  for (const r of results) {
    log(`  ${mark[r.status]} ${r.id} ${r.name}`);
    for (const n of r.notes) log(`             ${n}`);
  }
  if (inOrder === false) log('  Rows came back in a different order (is the playlist sorted by "Custom order"?)');
  for (const m of malformed) log(`  UNREADABLE (${m.why}): ${m.raw.slice(0, 100)}`);
}

// ------------------------------------------------------------ paste session

/** Clears the clipboard first, so our own copied text can never pass as Spotify's. */
async function readBack({ ask, clip, log }) {
  clip.write('spodb: waiting for Spotify');
  for (;;) {
    await ask('  2. In the playlist, click any row, press Ctrl+A then Ctrl+C. Press Enter here (also if nothing appeared). ');
    const text = clip.read();
    if (text.trim() !== 'spodb: waiting for Spotify') return parseRows(text);
    const a = await ask('  Nothing was copied. Is the playlist empty? [y = yes, nothing arrived / Enter = let me copy again] ');
    if (/^y/i.test(a.trim())) { log('  Recorded as nothing arrived.'); return []; }
  }
}

async function pasteBatch(run, probes, format, io) {
  const render = format === 'link' ? toLink : toUri;
  io.clip.write(probes.flatMap((p) => Array(p.copies).fill(render(p.fields))).join('\n'));
  await io.ask(`  1. ${probes.length} probe(s) are on your clipboard. Click inside the playlist, press Ctrl+V, wait for it to settle, press Enter here. `);
  return compare(run, probes, await readBack(io));
}

export async function runSession(io, { run = newRunId(), groups = GROUPS, persist = save } = {}) {
  const probes = buildProbes(run);
  const state = { run, mode: 'paste', format: null, attempted: [], clipboard: {}, api: null };
  const record = (outcome) => {
    for (const r of outcome.results) {
      state.clipboard[r.id] = r;
      if (!state.attempted.includes(r.id)) state.attempted.push(r.id);
    }
    persist(state);
  };

  // Which text form, if any, does Spotify accept?
  const smoke = probes.filter((p) => p.group === 'smoke');
  for (const format of ['uri', 'link']) {
    io.log(`\n[smoke] can Spotify take a pasted ${format === 'uri' ? 'spotify:local: URI' : 'open.spotify.com/local link'}?`);
    const outcome = await pasteBatch(run, smoke, format, io);
    report(outcome, io.log);
    record(outcome);
    if (outcome.results.some((r) => r.status !== 'missing')) { state.format = format; break; }
  }
  if (!state.format) {
    persist(state);
    io.log('\nPasting does not work in either form. Try real files: node experiment/probe.mjs files');
    return state;
  }

  for (const group of groups.filter((g) => g !== 'smoke')) {
    const batch = probes.filter((p) => p.group === group);
    io.log(`\n[${group}]${group === 'duplicate' ? ' if Spotify asks about duplicates, choose to add anyway' : ''}`);
    let outcome = await pasteBatch(run, batch, state.format, io);
    report(outcome, io.log);
    record(outcome);

    // One bad row may sink a whole paste, so retry the missing ones alone.
    const missing = batch.filter((p) => outcome.results.find((r) => r.id === p.id).status === 'missing');
    if (missing.length && batch.length > 1) {
      const a = await io.ask(`  ${missing.length} missing. Retry them one at a time? [Y/n] `);
      if (!/^n/i.test(a.trim())) {
        for (const p of missing) {
          io.log(`  - ${p.id} ${p.name}`);
          outcome = await pasteBatch(run, [p], state.format, io);
          report(outcome, io.log);
          record(outcome);
        }
      }
    }
  }
  persist(state);
  return state;
}

function summary(state, key, log) {
  const results = Object.values(state[key] ?? {});
  if (!results.length) return;
  const probes = buildProbes(state.run);
  const count = (s) => results.filter((r) => r.status === s).length;
  log(`\nSummary (${key === 'api' ? 'from Spotify servers' : 'from the desktop app'})`);
  log(`  exact ${count('exact')}, changed ${count('changed')}, missing ${count('missing')}`);
  if (state.format) log(`  Accepted paste form: ${state.format}`);
  if (results.some((r) => r.group === 'length')) {
    log(`  Longest title kept intact: ${longestExactTitle(results, probes) ?? 'none of the lengths tested'} chars`);
  }
  const text = results.filter((r) => r.group === 'text');
  if (text.length) {
    const bad = text.filter((r) => r.status !== 'exact').map((r) => r.name);
    log(`  Text round trip: ${bad.length ? `problems with ${bad.join(', ')}` : 'all exact'}`);
  }
}

// ------------------------------------------------------------- audio files

export function makeFiles(run, dir) {
  // A real file sets its own duration, so duration probes make no sense here.
  const probes = buildProbes(run).filter((p) => !p.durationProbe && p.copies === 1);
  mkdirSync(dir, { recursive: true });
  for (const p of probes) {
    const out = join(dir, `${run}-${p.id}.mp3`);
    const r = spawnSync('ffmpeg', [
      '-hide_banner', '-loglevel', 'error', '-y',
      '-f', 'lavfi', '-i', 'anullsrc=r=44100:cl=mono',
      '-f', 'ffmetadata', '-i', 'pipe:0',
      '-map', '0:a', '-map_metadata', '1', '-t', '5', '-b:a', '32k', '-id3v2_version', '4', out,
    ], { input: ffmetadata(p.fields), encoding: 'utf8', windowsHide: true });
    if (r.error) throw new Error(`Could not run ffmpeg: ${r.error.message}`);
    if (r.status !== 0) throw new Error(`ffmpeg failed on probe ${p.id}: ${r.stderr}`);
  }
  return probes;
}

// -------------------------------------------------------------------- CLI

const USAGE = `Usage:
  node experiment/probe.mjs run              paste test, guided
  node experiment/probe.mjs files            make tagged silent MP3s (if pasting fails)
  node experiment/probe.mjs check            read back the last run from the desktop app
  node experiment/probe.mjs api <playlist>   read back the last run from Spotify's servers
                                             (needs SPOTIFY_CLIENT_ID)`;

async function main([command, arg]) {
  const log = console.log;
  const withPrompt = async (fn) => {
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    try { return await fn({ ask: (q) => rl.question(q), clip: clipboard, log }); } finally { rl.close(); }
  };
  const attempted = (state) => buildProbes(state.run).filter((p) => state.attempted.includes(p.id));

  if (command === 'run') {
    log('Create an empty throwaway playlist in the Spotify desktop app and open it.');
    log('This replaces whatever is on your clipboard.');
    const state = await withPrompt((io) => runSession(io));
    summary(state, 'clipboard', log);
    log(`\nSaved: ${save(state)}`);
  } else if (command === 'files') {
    const run = newRunId();
    log('Generating MP3s...');
    const probes = makeFiles(run, AUDIO);
    save({ run, mode: 'files', format: null, attempted: probes.map((p) => p.id), clipboard: {}, api: null });
    log(`${probes.length} files for run ${run} are in ${AUDIO}`);
    log('In Spotify: Settings > Local Files, add that folder, then add those tracks to an empty playlist.');
    log('Then: node experiment/probe.mjs check');
  } else if (command === 'check') {
    const state = loadLatest();
    const outcome = await withPrompt(async (io) => compare(state.run, attempted(state), await readBack(io), { ignoreDuration: state.mode === 'files' }));
    report(outcome, log);
    state.clipboard = Object.fromEntries(outcome.results.map((r) => [r.id, r]));
    summary(state, 'clipboard', log);
    log(`\nSaved: ${save(state)}`);
  } else if (command === 'api' && arg) {
    const clientId = process.env.SPOTIFY_CLIENT_ID;
    if (!clientId) throw new Error('Set SPOTIFY_CLIENT_ID first (see experiment/README.md).');
    const id = playlistId(arg);
    const state = loadLatest();
    const rows = await fetchPlaylistRows(await (await signIn(clientId, log))(), id);
    const outcome = compare(state.run, attempted(state), rows, { ignoreDuration: state.mode === 'files' });
    report(outcome, log);
    state.api = Object.fromEntries(outcome.results.map((r) => [r.id, r]));
    summary(state, 'api', log);
    log(`\nSaved: ${save(state)}`);
  } else {
    log(USAGE);
    process.exitCode = command ? 1 : 0;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).catch((e) => { console.error(`\n${e.message}`); process.exitCode = 1; });
}
