// Downloads a public web page and makes it one file: its own scripts and styles go
// inside, and everything else points back to the original site.
import { lookup } from 'node:dns';
import { Agent as HttpAgent, request as http } from 'node:http';
import { Agent as HttpsAgent, request as https } from 'node:https';
import { BlockList, isIP } from 'node:net';
import { brotliDecompressSync, gunzipSync, inflateSync } from 'node:zlib';

/** An error whose message is meant for the visitor. */
export const problem = (status, message, extra) => Object.assign(new Error(message), { status, visible: true, ...extra });

const MAX_BYTES = 5 * 1024 * 1024;
const MAX_FILES = 100;
const TIMEOUT = 20_000;

const reserved = new BlockList();
for (const [net, bits] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24],
  ['192.0.2.0', 24], ['192.88.99.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 3],
]) reserved.addSubnet(net, bits, 'ipv4');
// These wrap or stand for other addresses, IPv4 ones included.
for (const [net, bits] of [['2001::', 23], ['2001:db8::', 32], ['2002::', 16], ['3fff::', 20]]) reserved.addSubnet(net, bits, 'ipv6');
const global6 = new BlockList();
global6.addSubnet('2000::', 3, 'ipv6');

/** Whether an IP address is on the public internet, and not in this computer's own network. */
export function isPublic(ip) {
  if (isIP(ip) === 4) return !reserved.check(ip, 'ipv4');
  return isIP(ip) === 6 && global6.check(ip, 'ipv6') && !reserved.check(ip, 'ipv6');
}

const tooBig = () => problem(422, 'That website is too big for the hub.', { tooBig: true });
const notPublic = () => problem(400, "The hub can only open public websites. For a page on your own computer, open its file or paste the HTML.");

/**
 * GETs a public address and returns { url, type, bytes }. The name is looked up and
 * checked as part of connecting, so it cannot point somewhere else a moment later.
 */
export async function download(address, { max = MAX_BYTES, signal, agents, allow = isPublic, anyPort = false } = {}) {
  let url = new URL(address);
  for (let hops = 0; hops <= 5; hops++) {
    const host = url.hostname.replace(/^\[|\]$/g, '');
    if (!/^https?:$/.test(url.protocol) || (url.port && !anyPort) || (isIP(host) && !allow(host))) throw notPublic();
    const res = await new Promise((resolve, reject) => {
      const req = (url.protocol === 'https:' ? https : http)({
        host, port: url.port || undefined, path: url.pathname + url.search, signal, agent: agents?.[url.protocol] ?? false,
        headers: { Host: url.host, Accept: '*/*', 'Accept-Encoding': 'gzip, br', 'User-Agent': 'Mozilla/5.0 (compatible; PageFetcher/1.0)' },
        lookup: (name, options, done) => lookup(name, { ...options, all: true }, (error, found) => {
          if (error) return done(error);
          if (!found.length || !found.every((a) => allow(a.address))) return done(notPublic());
          return options.all ? done(null, found) : done(null, found[0].address, found[0].family);
        }),
      }, resolve);
      req.on('error', reject).end();
    });
    if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
      res.destroy();
      url = new URL(res.headers.location, url);
      continue;
    }
    if (res.statusCode !== 200) { res.destroy(); throw problem(422, `That website answered with an error (${res.statusCode}).`); }
    const parts = [];
    let size = 0;
    for await (const part of res) {
      if ((size += part.length) > max) { res.destroy(); throw tooBig(); }
      parts.push(part);
    }
    let bytes = Buffer.concat(parts);
    const unpack = { gzip: gunzipSync, 'x-gzip': gunzipSync, br: brotliDecompressSync, deflate: inflateSync }[res.headers['content-encoding']?.toLowerCase()];
    if (unpack) {
      try { bytes = unpack(bytes, { maxOutputLength: max }); } catch (e) {
        throw e.code === 'ERR_BUFFER_TOO_LARGE' ? tooBig() : problem(422, "That page couldn't be read.");
      }
    }
    return { url, type: res.headers['content-type'] ?? '', bytes };
  }
  throw problem(422, 'That link keeps redirecting.');
}

function decode({ type, bytes }, html = false) {
  const label = type.match(/charset\s*=\s*"?([\w-]+)/i)?.[1] ?? (html && bytes.subarray(0, 1024).toString('latin1').match(/<meta[^>]+charset\s*=\s*["']?([\w-]+)/i)?.[1]);
  try { return new TextDecoder(label || 'utf-8').decode(bytes); } catch { return new TextDecoder().decode(bytes); }
}

const unescape = (s) => s.replace(/&(amp|quot|lt|gt|#39|#x27);/gi, (_, n) => ({ amp: '&', quot: '"', lt: '<', gt: '>' })[n.toLowerCase()] ?? "'");
const escape = (s) => s.replace(/&/g, '&amp;').replace(/"/g, '&quot;');

const ATTRIBUTE = /([^\s"'<>/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/g;
/** Values stay as they are written in the page; read() and write() deal with entities. */
const parse = (text) => {
  const attributes = new Map();
  for (const [, name, a, b, c] of text.matchAll(ATTRIBUTE)) if (!attributes.has(name.toLowerCase())) attributes.set(name.toLowerCase(), a ?? b ?? c ?? '');
  return attributes;
};
const read = (attributes, name) => unescape(attributes.get(name) ?? '');
const write = (attributes, name, value) => attributes.set(name, escape(value));
const print = (name, attributes) => `<${name}${[...attributes].map(([k, v]) => (v === '' ? ` ${k}` : ` ${k}="${v.replace(/"/g, '&quot;')}"`)).join('')}>`;

/** `from "x"`, `import "x"` and `import("x")`, with the name in the last group. */
const IMPORTS = /((?:\bfrom|\bimport)\s*\(?\s*)(["'`])([^"'`\s$]+)\2/g;
/** Styles that Vite, a common build tool, loads together with a lazy module. */
const VITE_STYLES = /\bm\.f\s*=\s*\[([^\]]*)\]/g;
/** Links within the page would follow <base> to the original site. */
const STAY = `<script>addEventListener('click',e=>{const a=e.target.closest?.('a[href^="#"]');if(a&&!e.defaultPrevented){e.preventDefault();location.hash=a.getAttribute('href')}})</script>`;
/** Code as a URL. Line breaks would be dropped from it, and "#" would end it. */
const dataUrl = (code) => `data:text/javascript,${code.replace(/[%#\r\n\t]/g, encodeURIComponent)}`;

const INSIDE = String.raw`((?:"[^"]*"|'[^']*'|[^>"'])*)`;
const PIECES = new RegExp(String.raw`<!--[\s\S]*?-->|<(script|style|textarea|title)\b${INSIDE}>([\s\S]*?)<\/\1\s*>|<([a-z][\w:-]*)\b${INSIDE}>`, 'gi');

/**
 * The page at `address` as { html, missing, url }. `missing` lists files that could not
 * come along. Scripts from `scriptSites` stay links, since the hub allows those.
 */
export async function grabPage(address, options = {}) {
  const agents = { 'http:': new HttpAgent({ keepAlive: true }), 'https:': new HttpsAgent({ keepAlive: true }) };
  try { return await grab(address, { agents, ...options }); } finally { for (const agent of Object.values(agents)) agent.destroy(); }
}

async function grab(address, { agents, scriptSites = [], get = download }) {
  const text = String(address ?? '').trim();
  const start = URL.parse(/^[a-z][a-z\d+.-]*:\/\//i.test(text) ? text : `https://${text}`);
  if (!text) throw problem(400, 'Paste the link to a website first.');
  if (!start?.hostname) throw notPublic();
  const signal = AbortSignal.timeout(TIMEOUT);
  let left = MAX_BYTES, files = 0;
  const fetchFile = async (url) => {
    if (++files > MAX_FILES) throw tooBig();
    const file = await get(url, { max: left, signal, agents });
    left -= file.bytes.length;
    return file;
  };

  let first;
  try { first = await fetchFile(start.href); } catch (e) {
    if (e.visible) throw e;
    throw problem(422, e.name === 'AbortError' || e.name === 'TimeoutError' ? 'That website took too long to answer.' : "The hub couldn't open that website. Check the link.");
  }
  if (!/^(text\/html|application\/xhtml\+xml)\b/i.test(first.type)) throw problem(422, "That link isn't a web page.");
  const source = decode(first, true), page = new URL(first.url);
  const pieces = [...source.matchAll(PIECES)];
  const given = pieces.find((m) => m[4]?.toLowerCase() === 'base' && read(parse(m[5]), 'href'));
  const base = (given && URL.parse(read(parse(given[5]), 'href'), page)) || page;

  const missing = new Set(), late = [];
  /** The full address. Pages on the hub cannot load plain http. */
  const full = (value, from = base) => {
    if (/^\s*(#|data:|blob:|about:|javascript:|mailto:|tel:)/i.test(value)) return value;
    const url = URL.parse(value.trim(), from);
    return url ? url.href : value;
  };
  const secure = (value, from) => full(value, from).replace(/^http:/i, 'https:');
  const css = (code, from) => code
    .replace(/url\(\s*(?:"([^"]*)"|'([^']*)'|([^"')\s]+))\s*\)/gi, (_, a, b, c) => `url("${secure(a ?? b ?? c, from).replaceAll('"', '%22')}")`)
    .replace(/(@import\s+)(?:"([^"]*)"|'([^']*)')/gi, (_, at, a, b) => `${at}"${secure(a ?? b, from)}"`);
  const srcset = (value) => (/data:/i.test(value) ? value : value.replace(/([^\s,]\S*[^\s,]|[^\s,])(\s+[\d.]+[wxh])?/g, (_, url, size = '') => secure(url) + size));

  /** A file of the site, or null if it is not there. */
  const part = async (url) => {
    try { return decode(await fetchFile(url)); } catch (e) {
      if (e.tooBig) throw e;
      missing.add(url);
      return null;
    }
  };

  // Modules find each other through an import map, which holds the code itself.
  const modules = new Map(), imports = {}, prefixes = {};
  let mapAt = -1, headAt = -1, scripted = false;
  const wanted = (name, from) => {
    if (/^(\.{0,2}\/|https?:)/.test(name)) return URL.parse(name, from)?.href;
    const prefix = Object.keys(prefixes).filter((p) => name.startsWith(p)).sort((a, b) => b.length - a.length)[0];
    return prefix && URL.parse(name.slice(prefix.length), prefixes[prefix])?.href;
  };
  /** The name to import a file by. Known before its code is, since modules can import each other in circles. */
  async function module(url) {
    if (scriptSites.includes(new URL(url).host)) return secure(url);
    if (!modules.has(url)) {
      const name = `page/${modules.size}`;
      modules.set(url, name);
      const code = await part(url);
      if (code !== null) {
        for (const [, list] of code.matchAll(VITE_STYLES)) for (const [, , path] of list.matchAll(/(["'`])([^"'`]+\.css)\1/g)) await lazyStyle(path, url);
        imports[name] = dataUrl(await link(code, url));
      }
    }
    return modules.get(url);
  }
  const styles = new Set();
  /** Vite skips a style that the page already links to, so a switched-off link stands in for the original. */
  async function lazyStyle(path, from) {
    const folder = `/${path.split('/')[0]}/`, at = from.lastIndexOf(folder);
    const url = new URL(path, path.startsWith('.') || at < 0 ? from : from.slice(0, at + 1));
    if (styles.has(url.href)) return;
    styles.add(url.href);
    const code = await part(url.href);
    if (code === null) return;
    const href = url.origin === page.origin ? url.pathname : url.href;
    late.push(`<link rel="stylesheet" href="${escape(href)}" disabled><style>${css(code, url.href).replace(/<\/style/gi, '<\\/style')}</style>`);
  }
  async function link(code, from) {
    let out = '', end = 0;
    for (const m of code.matchAll(IMPORTS)) {
      const url = wanted(m[3], from);
      if (!url) continue;
      out += code.slice(end, m.index) + m[1] + JSON.stringify(await module(url));
      end = m.index + m[0].length;
    }
    return (out + code.slice(end)).replace(/\bimport\.meta\.url\b/g, JSON.stringify(from));
  }
  async function readMap(text) {
    let map;
    try { map = Object.entries(JSON.parse(text).imports); } catch { return; }
    for (const [name, value] of map) {
      const url = URL.parse(value, base)?.href;
      if (url && name.endsWith('/')) prefixes[name] = imports[name] = url;
      else if (url && scriptSites.includes(new URL(url).host)) imports[name] = secure(url);
      else if (url) { const own = await module(url); if (imports[own]) imports[name] = imports[own]; }
    }
  }

  const closed = (code) => code.replace(/<(\/script|!--)/gi, (_, end) => `<\\${end}`);

  async function script(attributes, body) {
    if (attributes.has('nomodule')) return '';
    scripted = true;
    const src = read(attributes, 'src'), type = read(attributes, 'type').toLowerCase();
    if (type === 'module' || type === 'importmap') {
      if (mapAt < 0) mapAt = html.length;
      if (type === 'importmap') { await readMap(body); return ''; }
      return `<script type="module">${closed(src ? `import ${JSON.stringify(await module(full(src)))};` : await link(body, base.href))}</script>`;
    }
    if (!src) return `${print('script', attributes)}${body}</script>`;
    const url = full(src);
    if (/^(data|blob):/i.test(url)) return `${print('script', attributes)}</script>`;
    if (scriptSites.includes(URL.parse(url)?.host)) return `${print('script', write(attributes, 'src', secure(src)))}</script>`;
    const code = await part(url);
    if (code === null) return '';
    const deferred = (attributes.has('defer') || attributes.has('async'));
    for (const name of ['src', 'integrity', 'crossorigin', 'defer', 'async', 'nonce']) attributes.delete(name);
    const inline = `${print('script', attributes)}${closed(code)}</script>`;
    if (!deferred) return inline;
    // Inline scripts run at once, so these move to where the page has loaded.
    late.push(inline);
    return '';
  }

  async function tag(name, attributes, whole) {
    const rel = read(attributes, 'rel').toLowerCase().split(/\s+/);
    if (name === 'base' || (name === 'meta' && /^content-security-policy/i.test(read(attributes, 'http-equiv')))) return '';
    if (name === 'link') {
      if (rel.some((r) => ['modulepreload', 'preload', 'prefetch', 'manifest'].includes(r))) return '';
      const url = full(read(attributes, 'href'));
      if (rel.includes('stylesheet') && !rel.includes('alternate') && URL.parse(url)?.origin === page.origin) {
        const code = await part(url), media = attributes.get('media');
        return code === null ? '' : `${print('style', new Map(media ? [['media', media]] : []))}${css(code, url).replace(/<\/style/gi, '<\\/style')}</style>`;
      }
    }
    let changed = false;
    const set = (key, change) => {
      const old = read(attributes, key);
      if (!old) return;
      const value = change(old);
      if (value !== old) { write(attributes, key, value); changed = true; }
    };
    for (const key of ['src', 'poster', 'data-src']) set(key, (v) => secure(v));
    set('href', (v) => (name === 'a' || name === 'area' ? full(v) : secure(v)));
    for (const key of ['srcset', 'imagesrcset', 'data-srcset']) set(key, srcset);
    set('style', (v) => css(v, base));
    if (!changed) return whole;
    return whole.endsWith('/>') ? print(name, attributes).replace(/>$/, '/>') : print(name, attributes);
  }

  // One file at a time, which keeps scripts in order and the total size in check.
  let html = '', at = 0;
  for (const m of pieces) {
    const [whole, raw, rawAttributes, body, name, attributes] = m;
    html += source.slice(at, m.index);
    at = m.index + whole.length;
    const element = raw?.toLowerCase();
    if (element === 'script') html += await script(parse(rawAttributes), body);
    else if (element === 'style') html += `<style${rawAttributes}>${css(body, base)}</style>`;
    else html += name ? await tag(name.toLowerCase(), parse(attributes), whole) : whole;
    if (headAt < 0 && name?.toLowerCase() === 'head') headAt = html.length;
  }
  html += source.slice(at);
  if (Object.keys(imports).length) {
    html = `${html.slice(0, mapAt)}<script type="importmap">${JSON.stringify({ imports }).replaceAll('<', '\\u003c')}</script>${html.slice(mapAt)}`;
  }
  if (scripted) {
    // Scripts can ask for more files by relative addresses.
    if (headAt < 0) headAt = html.match(/^\s*(?:<!--[\s\S]*?-->\s*)*(?:<!doctype[^>]*>\s*)?(?:<html\b[^>]*>)?/i)[0].length;
    html = `${html.slice(0, headAt)}<base href="${escape(base.href)}">${STAY}${html.slice(headAt)}`;
  }
  if (late.length) {
    const end = html.toLowerCase().lastIndexOf('</body');
    html = end < 0 ? html + late.join('') : html.slice(0, end) + late.join('') + html.slice(end);
  }
  return { html, missing: [...missing], url: page.href };
}
