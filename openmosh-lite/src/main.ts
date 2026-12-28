import { CATALOG, getDefinition } from 'openmosh/effects/index';
import { generateMosh, randomizeParams, rerollEffect } from 'openmosh/editor/mosh';
import { frameLooksDead } from 'openmosh/editor/frame-check';
import { Renderer } from './renderer';
import { drawCover } from './cover';

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const el = (tag: string, props: Record<string, any> = {}, ...children: (Node | string)[]) => {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) k.includes('-') ? node.setAttribute(k, v) : ((node as any)[k] = v);
  node.append(...children);
  return node;
};

let hush: ReturnType<typeof setTimeout>;
function say(text: string, stay = false) {
  $('message').textContent = text;
  $('message').hidden = false;
  clearTimeout(hush);
  if (!stay) hush = setTimeout(() => ($('message').hidden = true), 5000);
}

// ---- The songs this page came from
type Track = { title: string; seconds: number };
let data: { page: Track[]; playlist: string | null; songs: number } = { page: [], playlist: null, songs: 0 };
try { data = JSON.parse($('data').textContent!); } catch { /* opened as a plain file */ }
if (data.songs) {
  $('origin').append(`This app is stored in a Spotify playlist as ${data.songs} songs that don't exist. `);
  // There is no playlist to link to in a preview.
  if (data.playlist?.startsWith('https://open.spotify.com/playlist/')) {
    $('origin').append(el('a', { href: data.playlist, target: '_blank', rel: 'noopener' }, 'See the songs'));
  }
}

// ---- The chain
const HIDDEN = new Set(['sync', 'division']); // these need music
let effects: any[] = CATALOG.map(({ definition: d }: any) => ({
  instanceId: d.id, defId: d.id, enabled: false, locked: false, expanded: false,
  values: Object.fromEntries(d.params.map((p: any) => [p.key, p.defaultValue])),
}));
const live = () => effects.filter((e) => e.enabled);

function changed(fresh = false) {
  const on = live();
  for (const e of on) if (e.values.sync) e.values.sync = 'free';
  renderer.forget(fresh ? new Set() : new Set(on.map((e) => e.instanceId)));
  list();
  dirty = true;
}
function mosh() {
  for (let tries = 0; tries < 6; tries++) {
    generateMosh(effects, {
      moshMin: 3, moshMax: 5, moshStyle: 'curated', randomizeOrder: true, moshAudioLink: false, moshAudioLinkStrength: 0, hasAudio: false,
    });
    changed(true);
    for (let i = 0; i < 3; i++) renderer.draw(live(), time + i / 60, 1 / 60);
    if (!looksDead()) break;
  }
}
const tiny = Object.assign(document.createElement('canvas'), { width: 64, height: 64 }).getContext('2d', { willReadFrequently: true })!;
function looksDead() {
  tiny.drawImage(renderer.canvas, 0, 0, 64, 64);
  return frameLooksDead(tiny.getImageData(0, 0, 64, 64).data, 64, 64);
}

function list() {
  const on = live();
  $('empty').hidden = on.length > 0;
  const focus = document.activeElement?.getAttribute('data-key');
  $('chain').replaceChildren(...on.map((e) => {
    const def = getDefinition(e.defId)!;
    const button = (key: string, text: string, label: string, onclick: () => void, extra = {}) =>
      el('button', { onclick, 'data-key': `${e.instanceId} ${key}`, 'aria-label': `${label} ${def.name}`, ...extra }, text);
    const item = el('li', {}, el('div', { className: 'row' },
      button('open', def.name, 'Settings for', () => { e.expanded = !e.expanded; list(); }, { className: 'name', 'aria-expanded': String(e.expanded) }),
      button('roll', 'Reroll', 'Reroll', () => { rerollEffect(e); changed(); }),
      button('off', '✕', 'Remove', () => { e.enabled = false; changed(); }),
    ));
    if (e.expanded) item.append(settings(e, def));
    return item;
  }));
  if (focus) document.querySelector<HTMLElement>(`[data-key="${focus}"]`)?.focus();
  $('add').replaceChildren(el('option', { value: '' }, 'Choose one'), ...effects.filter((e) => !e.enabled)
    .map((e) => el('option', { value: e.instanceId }, getDefinition(e.defId)!.name))
    .sort((a, b) => a.textContent!.localeCompare(b.textContent!)));
}

function settings(e: any, def: any) {
  const box = el('div', { className: 'params' });
  for (const p of def.params) {
    if (HIDDEN.has(p.key) || (p.visibleWhen && !p.visibleWhen({ ...e.values, sync: 'free' }))) continue;
    const value = e.values[p.key];
    const set = (v: number | string, redraw = false) => { e.values[p.key] = v; dirty = true; if (redraw) list(); };
    const key = { 'data-key': `${e.instanceId} ${p.key}` };
    if (p.type === 'range') {
      const show = (v: number) => String(+v.toFixed(2)), out = el('output', {}, show(value));
      box.append(el('label', {}, p.label, out, el('input', {
        type: 'range', min: p.min, max: p.max, step: p.step || 'any', value, ...key,
        oninput: (ev: any) => { set(+ev.target.value); out.textContent = show(+ev.target.value); },
      })));
    } else if (p.type === 'select') {
      const select = el('select', { ...key, onchange: (ev: any) => set(ev.target.value, true) }, ...p.options.map((o: any) => el('option', { value: o.value }, o.label)));
      (select as HTMLSelectElement).value = String(value);
      box.append(el('label', {}, p.label, select));
    } else if (p.type === 'checkbox') {
      box.append(el('label', {}, p.label, el('input', { type: 'checkbox', checked: !!value, ...key, onchange: (ev: any) => set(ev.target.checked ? 1 : 0, true) })));
    } else if (p.type === 'color') {
      box.append(el('label', {}, p.label, el('input', { type: 'color', value, ...key, oninput: (ev: any) => set(ev.target.value) })));
    }
  }
  return box;
}

// ---- The picture
let video: HTMLVideoElement | null = null, name = 'cover', loading = 0;
/** Scales down to what a phone can still render smoothly. */
function shrink(w: number, h: number, longest: number) {
  const k = Math.min(1, longest / Math.max(w, h));
  return [Math.max(1, Math.round(w * k)), Math.max(1, Math.round(h * k))] as const;
}
const sheet = document.createElement('canvas').getContext('2d')!;
function show(picture: CanvasImageSource, w: number, h: number) {
  if (sheet.canvas.width !== w || sheet.canvas.height !== h) Object.assign(sheet.canvas, { width: w, height: h });
  sheet.fillStyle = '#0a0a0c';
  sheet.fillRect(0, 0, w, h);
  sheet.drawImage(picture, 0, 0, w, h);
  renderer.load(sheet.canvas, w, h);
  dirty = true;
}
function dropVideo() {
  if (!video) return;
  video.pause();
  URL.revokeObjectURL(video.src);
  video = null;
}
async function newCover() {
  const mine = ++loading;
  const canvas = await drawCover(data.page.length ? data.page.map((t) => t.title) : ['SpoDBstoresthisappasasong', 'NoneOfTheseSongsExistAtAll']);
  if (mine !== loading) return;
  dropVideo();
  name = 'cover';
  show(canvas, canvas.width, canvas.height);
  renderer.forget();
}
async function open(file?: File | null) {
  if (!file) return;
  const mine = ++loading, url = URL.createObjectURL(file);
  try {
    if (file.type.startsWith('video/')) {
      const next = Object.assign(document.createElement('video'), { src: url, muted: true, loop: true, playsInline: true });
      await new Promise((ok, no) => { next.onloadeddata = ok; next.onerror = no; });
      if (!next.videoWidth) throw new Error('No picture');
      await next.play();
      if (mine !== loading) { next.pause(); URL.revokeObjectURL(url); return; }
      dropVideo();
      video = next;
      show(video, ...shrink(video.videoWidth, video.videoHeight, 1280));
    } else {
      const image = new Image();
      image.src = url;
      await image.decode();
      if (mine !== loading) return;
      dropVideo();
      show(image, ...shrink(image.naturalWidth || 1024, image.naturalHeight || 1024, 1600));
    }
    name = file.name.replace(/\.[^.]*$/, '') || 'picture';
    renderer.forget();
    if (!live().length) mosh();
  } catch {
    say("Couldn't open that file. Try a JPG, PNG, WebP, MP4 or WebM.");
  } finally {
    if (!video || video.src !== url) URL.revokeObjectURL(url);
  }
}

// ---- Drawing
let renderer: Renderer, dirty = true, time = 0, then = 0, plain = false;
function frame(now: number) {
  requestAnimationFrame(frame);
  // 30 frames a second. On faster screens Melt moves less than a pixel per frame, which rounds to nothing.
  if (now - then < 30) return;
  const dt = Math.min(0.1, (now - then) / 1000);
  then = now;
  const on = plain ? [] : live();
  const moves = on.some((e) => CATALOG.find((c: any) => c.definition.id === e.defId).shader.animated || getDefinition(e.defId)!.needsPlayback);
  if (!dirty && !video && !moves) return;
  if (video && !video.paused) show(video, renderer.width, renderer.height);
  time += dt;
  dirty = false;
  renderer.draw(on, time, dt);
}

// ---- Saving
function save() {
  renderer.draw(live(), time, 0);
  renderer.canvas.toBlob((blob) => {
    if (!blob) return say("Couldn't save the picture. Try a smaller one.");
    const url = URL.createObjectURL(blob);
    el('a', { href: url, download: `${name}-moshed.png` }).click();
    setTimeout(() => URL.revokeObjectURL(url), 10000);
  });
}

// ---- Controls
function start() {
  try { renderer = new Renderer($<HTMLCanvasElement>('view')); } catch {
    for (const b of document.querySelectorAll<HTMLButtonElement>('#bar button')) b.disabled = true;
    return say("This app needs WebGL 2, and your browser doesn't have it or has it turned off.", true);
  }
  $('mosh').onclick = mosh;
  $('cover').onclick = newCover;
  $('load').onclick = () => $('file').click();
  $('file').onchange = () => { const input = $<HTMLInputElement>('file'); open(input.files?.[0]); input.value = ''; };
  $('save').onclick = save;
  $('add').onchange = () => {
    const e = effects.find((x) => x.instanceId === $<HTMLSelectElement>('add').value);
    if (!e) return;
    randomizeParams(e.values, getDefinition(e.defId)!);
    e.enabled = e.expanded = true;
    // New effects go to the end of the chain.
    effects = [...effects.filter((x) => x !== e), e];
    changed();
  };
  const view = $('view');
  view.onpointerdown = () => { plain = dirty = true; };
  for (const type of ['pointerup', 'pointercancel', 'blur']) addEventListener(type, () => { if (plain) { plain = false; dirty = true; } });
  view.oncontextmenu = (ev) => { if (plain) ev.preventDefault(); };
  view.addEventListener('webglcontextlost', () => say('Your graphics card reset. Reload the page to keep going.', true));
  addEventListener('dragover', (ev) => { ev.preventDefault(); $('stage').classList.add('drop'); });
  addEventListener('dragleave', (ev) => { if (!ev.relatedTarget) $('stage').classList.remove('drop'); });
  addEventListener('drop', (ev) => { ev.preventDefault(); $('stage').classList.remove('drop'); open(ev.dataTransfer?.files[0]); });
  addEventListener('paste', (ev) => open(ev.clipboardData?.files[0]));

  newCover().then(() => {
    mosh();
    requestAnimationFrame(frame);
  });
}
start();
