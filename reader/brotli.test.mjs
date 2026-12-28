import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import test from 'node:test';
import { brotliCompressSync, brotliDecompressSync, constants as c } from 'node:zlib';
import { unbrotli } from './src/brotli.mjs';

const words = readFileSync(new URL('src/words.bin', import.meta.url));
const root = new URL('../', import.meta.url);

test('unpacks what Node packs, at every setting', () => {
  let seed = 7;
  const random = () => (seed = seed * 48271 % 2147483647) / 2147483647;
  const files = [...readdirSync(new URL('src/', root)).map((f) => `src/${f}`), 'hub/index.html', 'chiptune/index.html', 'site/index.html', 'README.md'].map((f) => readFileSync(new URL(f, root)));
  const inputs = [
    Buffer.alloc(0), Buffer.from('a'), Buffer.from('Zażółć gęślą jaźń 🐢 '.repeat(30)), Buffer.alloc(100_000, 'ab'), ...files, Buffer.concat(files),
    Buffer.from(Array.from({ length: 70_000 }, () => random() * 256)), Buffer.from(Array.from({ length: 70_000 }, () => random() ** 4 * 256)),
    Buffer.concat([files[0], Buffer.from(Array.from({ length: 30_000 }, () => random() * 256)), files[1]]),
  ];
  for (const input of inputs) {
    for (const quality of [0, 1, 4, 5, 9, 11]) for (const lgwin of quality === 11 ? [10, 16, 22] : [18]) for (const mode of [0, 1, 2]) for (const extra of quality === 11 && mode === 2 ? [[0, 0], [1, 12], [3, 120]] : [[0, 0]]) {
      const packed = brotliCompressSync(input, { params: { [c.BROTLI_PARAM_QUALITY]: quality, [c.BROTLI_PARAM_LGWIN]: lgwin, [c.BROTLI_PARAM_MODE]: mode, [c.BROTLI_PARAM_NPOSTFIX]: extra[0], [c.BROTLI_PARAM_NDIRECT]: extra[1] } });
      assert.ok(input.equals(unbrotli(packed, words)), `${input.length} bytes, quality ${quality}, window ${lgwin}, mode ${mode}, ${extra}`);
    }
  }
});

/** A stream with nothing but one word of the list, changed in one way. */
function oneWord(length, distance, size) {
  const bits = [];
  const put = (value, n) => { for (let i = 0; i < n; i++) bits.push(value >> i & 1); };
  const only = (symbol, n) => { put(1, 2); put(0, 2); put(symbol, n); };
  // A distance is 2 or 3 at the top, then the extra bits.
  const x = distance - 1 + 4, extra = 31 - Math.clz32(x) - 1, high = (x >> extra) - 2;
  const copyCode = length < 10 ? length - 2 : length < 12 ? 8 : length < 14 ? 9 : length < 18 ? 10 : length < 22 ? 11 : 12;
  const copyFrom = [10, 12, 14, 18, 22][copyCode - 8], copyBits = [1, 1, 2, 2, 3][copyCode - 8];
  put(0, 1); // window
  put(1, 1); put(0, 1); put(0, 2); put(size - 1, 16); // the last block, and its size
  put(0, 3); put(0, 6); put(0, 2); put(0, 2); // no block kinds, plain distances, no maps
  only(0, 8);
  only(copyCode < 8 ? 128 + copyCode : 192 + copyCode - 8, 10);
  only(16 + 2 * (extra - 1) + high, 6);
  if (copyCode >= 8) put(length - copyFrom, copyBits);
  put(x & 2 ** extra - 1, extra);
  while (bits.length % 8) bits.push(0);
  return Uint8Array.from({ length: bits.length / 8 }, (_, i) => bits.slice(i * 8, i * 8 + 8).reduce((n, b, j) => n | b << j, 0));
}

test('knows every way to change a word, and every length of word', () => {
  const sizes = [0, 0, 0, 0, 10, 10, 11, 11, 10, 10, 10, 10, 10, 9, 9, 8, 7, 7, 8, 7, 7, 6, 6, 5, 5];
  let compared = 0;
  for (let length = 4; length <= 24; length++) {
    for (let change = 0; change < 121; change++) {
      const count = 2 ** sizes[length];
      for (const word of [0, count - 1, change * 37 % count]) {
        // The stream has to state the size, so look for the one that Node accepts.
        for (let size = 1; size <= length + 16; size++) {
          const stream = oneWord(length, 1 + word + change * count, size);
          let expected;
          try { expected = brotliDecompressSync(stream); } catch { continue; }
          assert.deepEqual(Buffer.from(unbrotli(stream, words)), expected, `length ${length}, change ${change}, word ${word}`);
          compared++;
          break;
        }
      }
    }
  }
  // Dropping letters can leave nothing of a short word, which no stream can state.
  assert.ok(compared > 21 * 121 * 3 - 200, String(compared));
});

test('damaged data gives an error, never a hang', () => {
  const packed = brotliCompressSync(readFileSync(new URL('hub/index.html', root)));
  for (const cut of [0, 1, 10, 1000, packed.length - 1]) assert.throws(() => unbrotli(packed.subarray(0, cut), words), `cut at ${cut}`);
  for (let i = 0; i < 300; i++) {
    const broken = Uint8Array.from(packed);
    broken[i * 13 % packed.length] ^= 1 << i % 8;
    try { unbrotli(broken, words, 1e6); } catch (e) { assert.match(e.message, /Damaged|too much/); }
  }
  assert.throws(() => unbrotli(brotliCompressSync(Buffer.alloc(1e6)), words, 1000), /too much/);
});
