import { PICTURE } from '../../src/picture.mjs';
import { find, readSongs, standalone } from './read.mjs';

const $ = (id) => document.getElementById(id);
const count = (n, one = 'song') => `${n.toLocaleString('en')} ${one}${n === 1 ? '' : 's'}`;
const el = (name, text, fields = {}) => Object.assign(document.createElement(name), { textContent: text }, fields);

/** Runs inside a shown page, which cannot open the site's other pages by itself. */
const LINKS = `<script>addEventListener('click',e=>{const a=e.target.closest?.('a[href]');if(!a||e.defaultPrevented)return;const h=a.getAttribute('href');
if(h[0]==='#'){e.preventDefault();location.hash=h}else if(/^([a-z][a-z\\d+.-]*:|\\/\\/)/i.test(h)){a.target||='_blank'}else{e.preventDefault();parent.postMessage({spodb:h},'*')}})</script>`;

const words = (async () => {
  const packed = Uint8Array.from(atob($('words').textContent.trim()), (c) => c.charCodeAt(0));
  return new Uint8Array(await new Response(new Blob([packed]).stream().pipeThrough(new DecompressionStream('deflate-raw'))).arrayBuffer());
})();

let site, text, shown;

function save(name, type, content) {
  const link = el('a', '', { href: URL.createObjectURL(new Blob([content], { type })), download: name });
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 10_000);
}
const fileName = (title) => title.replace(/[\\/:*?"<>|\p{Cc}]+/gu, ' ').trim().slice(0, 80) || 'page';

function say(message) { $('said').textContent = message; }

function show(file) {
  let html;
  try { html = standalone(site, file); } catch { return say(`${file.path} is damaged and can't be opened.`), false; }
  shown = { file, html, title: new DOMParser().parseFromString(html, 'text/html').title || file.path };
  // A new frame each time, so nothing of the last page stays.
  const frame = el('iframe', '', { title: shown.title, srcdoc: html + LINKS, allow: 'fullscreen; autoplay; clipboard-write' });
  frame.setAttribute('sandbox', 'allow-scripts allow-forms allow-modals allow-downloads allow-pointer-lock allow-popups allow-popups-to-escape-sandbox');
  $('page').replaceChildren(frame);
  view('page');
  return true;
}

function view(name) {
  $('start').hidden = name !== 'start';
  $('reading').hidden = name === 'start';
  $('page').hidden = name !== 'page';
  $('contents').hidden = name !== 'contents';
  document.body.classList.toggle('open', name !== 'start');
  $('toggle').hidden = !shown;
  $('toggle').textContent = name === 'contents' ? 'Back to the page' : 'Contents';
  $('save').hidden = name !== 'page';
  $('title').textContent = shown && name === 'page' ? shown.title : 'What this playlist holds';
  document.title = shown && name === 'page' ? shown.title : 'SpoDB Reader';
}

function list() {
  $('files').replaceChildren(...[...site.files.values()].map((file) => {
    const row = el('li', ''), bytes = (() => { try { return file.bytes(); } catch { return null; } })();
    row.append(el('b', file.path), el('span', bytes ? `${count(file.songs.length)}, ${count(bytes.length, 'byte')}` : 'Damaged'));
    if (bytes && /^(text\/html$|image\/)/.test(file.type)) row.append(el('button', 'Open', { className: 'plain', onclick: () => show(file) }));
    if (bytes) row.append(el('button', 'Save', { className: 'plain', onclick: () => save(file.path.split('/').pop(), file.type, bytes) }));
    return row;
  }));
  $('values').replaceChildren(...site.values.flatMap(([key, value]) => [el('dt', key), el('dd', typeof value === 'string' ? value : JSON.stringify(value, null, 2))]));
  $('broken').replaceChildren(...site.missing.map((m) => el('li', `${m.name}: ${m.lost ? `${m.lost} of ${count(m.total)} missing` : 'damaged'}`)));
  for (const [id, some] of [['has-files', site.files.size], ['has-values', site.values.length], ['has-broken', site.missing.length]]) $(id).hidden = !some;
}

async function read(input) {
  site = shown = undefined;
  if (!input.trim()) return say('');
  say('Reading the songs');
  let found;
  try { found = readSongs(input, await words); } catch { return say("Those songs can't be read. Copy them from Spotify again."); }
  if (!found.songs) return say('There are no SpoDB songs in there. In Spotify, click a song in the playlist first, then press Ctrl+A and Ctrl+C.');
  const lost = found.missing.reduce((n, m) => n + m.lost, 0);
  const index = found.files.get('/index.html') ?? [...found.files.values()].find((f) => PICTURE.test(f.path));
  if (!found.files.size && !found.values.length) {
    return say(lost ? `${count(found.songs)} read, but ${lost} more are missing. Scroll to the end of the playlist in Spotify so that all of it loads, then copy everything again.`
      : found.missing.length ? 'Some of these songs were changed, so nothing in them can be read.' : 'This playlist is empty. Everything in it was deleted.');
  }
  site = found;
  text = input;
  $('songs').textContent = count(site.songs);
  list();
  say('');
  $('paste').value = '';
  if (!index || !show(index)) view('contents');
}

$('paste').oninput = (e) => read(e.target.value);
document.addEventListener('paste', (e) => {
  if (e.target === $('paste')) return;
  e.preventDefault();
  read(e.clipboardData.getData('text/plain'));
});
const open = async (file) => { if (file) read(await file.text()); };
$('open').onclick = () => $('file').click();
$('file').onchange = (e) => { open(e.target.files[0]); e.target.value = ''; };
document.addEventListener('dragover', (e) => e.preventDefault());
document.addEventListener('drop', (e) => {
  e.preventDefault();
  if (e.dataTransfer.files.length) open(e.dataTransfer.files[0]);
  else read(e.dataTransfer.getData('text/plain'));
});
$('another').onclick = () => { site = shown = undefined; $('page').replaceChildren(); view('start'); $('paste').focus(); };
$('toggle').onclick = () => view($('contents').hidden ? 'contents' : 'page');
$('save').onclick = () => save(`${fileName(shown.title)}.html`, 'text/html', shown.html);
$('save-songs').onclick = () => save(`${fileName(shown?.title ?? 'songs')}.txt`, 'text/plain', text);
addEventListener('message', (e) => {
  if (e.source !== $('page').firstChild?.contentWindow || typeof e.data?.spodb !== 'string') return;
  const file = find(site.files, e.data.spodb, shown.file.path) ?? site.files.get('/404.html');
  if (file?.type === 'text/html') show(file);
  else if (file) save(file.path.split('/').pop(), file.type, file.bytes());
});
$('online').hidden = !location.protocol.startsWith('http');
$('online').firstChild.href = location.pathname;
view('start');
