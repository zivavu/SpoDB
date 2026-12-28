#!/usr/bin/env node
// Puts the reader and the parts of SpoDB it needs into one file: reader/spodb-reader.html
import { readFileSync, writeFileSync } from 'node:fs';
import { basename } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { deflateRawSync } from 'node:zlib';
import { APP_POLICY } from '../src/hub.mjs';

const here = (path) => new URL(path, import.meta.url);
const PARTS = ['../src/uri.mjs', '../src/log.mjs', '../src/picture.mjs', 'src/brotli.mjs', 'src/read.mjs', 'src/ui.mjs'];

/** What log.mjs takes from Node. The reader never writes, so it only needs checksums. */
const NODE = `const $node_crypto = {}, $node_zlib = {
  crc32(text) {
    let crc = -1;
    for (const byte of new TextEncoder().encode(text)) { crc ^= byte; for (let i = 0; i < 8; i++) crc = crc >>> 1 ^ (crc & 1 && 0xedb88320); }
    return ~crc >>> 0;
  },
};`;
const nameOf = (path) => `$${path.startsWith('node:') ? path.replace(':', '_') : basename(path, '.mjs')}`;

function part(path) {
  const names = [];
  const code = readFileSync(here(path), 'utf8').replace(/\r\n/g, '\n')
    .replace(/^import (\{[^}]*\}) from '([^']+)';$/gm, (_, wanted, from) => `const ${wanted} = ${nameOf(from)};`)
    .replace(/^export ((?:async )?function|const|class) (\w+)/gm, (_, kind, name) => { names.push(name); return `${kind} ${name}`; });
  if (/^(import|export)\b/m.test(code)) throw new Error(`${path} has an import or export this cannot handle`);
  return `const ${nameOf(path)} = (() => {\n${code}\nreturn { ${names.join(', ')} };\n})();`;
}

export function build() {
  const fields = {
    // A <meta> tag cannot set these two.
    policy: APP_POLICY.split('; ').filter((rule) => !/^(sandbox|frame-ancestors)/.test(rule)).join('; '),
    words: deflateRawSync(readFileSync(here('src/words.bin')), { level: 9 }).toString('base64'),
    script: [NODE, ...PARTS.map(part)].join('\n').replace(/<\/script/g, '<\\/script').replace(/<!--/g, '<\\!--'),
  };
  return readFileSync(here('src/page.html'), 'utf8').replace(/\r\n/g, '\n').replace(/\{\{(\w+)\}\}/g, (_, name) => fields[name]);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const file = here('spodb-reader.html'), html = build();
  writeFileSync(file, html);
  console.log(`${fileURLToPath(file)}: ${Math.round(html.length / 1024)} KB`);
}
