// Unpacks Brotli (RFC 7932), because Chrome's DecompressionStream cannot.
// `words` is the format's built-in word list, 122,784 bytes.

const WORD_BITS = [0, 0, 0, 0, 10, 10, 11, 11, 10, 10, 10, 10, 10, 9, 9, 8, 7, 7, 8, 7, 7, 6, 6, 5, 5];
const WORD_START = WORD_BITS.reduce((at, bits, i) => [...at, at[i] + (bits ? i << bits : 0)], [0]);

// Number ranges, as [first value, extra bits].
const ranges = (first, extra) => extra.reduce((list, bits, i) => [...list, [i ? list[i - 1][0] + 2 ** extra[i - 1] : first, bits]], []);
const INSERT = ranges(0, [0, 0, 0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 7, 8, 9, 10, 12, 14, 24]);
const COPY = ranges(2, [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 7, 8, 9, 10, 24]);
const BLOCK = ranges(1, [2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 6, 6, 7, 8, 9, 10, 11, 12, 13, 24]);
const INSERT_CELL = [0, 0, 0, 0, 8, 8, 0, 16, 8, 16, 16], COPY_CELL = [0, 8, 0, 8, 0, 8, 16, 0, 16, 8, 16];

const LENGTH_ORDER = [1, 2, 3, 4, 0, 5, 17, 6, 16, 7, 8, 9, 10, 11, 12, 13, 14, 15];
const LENGTH_BITS = [2, 2, 2, 3, 2, 2, 2, 4, 2, 2, 2, 3, 2, 2, 2, 4], LENGTH_VALUE = [0, 4, 3, 2, 0, 4, 3, 1, 0, 4, 3, 2, 0, 4, 3, 5];

/** Recent distances: which one, and what to add. */
const RECENT = [[0, 0], [1, 0], [2, 0], [3, 0], [0, -1], [0, 1], [0, -2], [0, 2], [0, -3], [0, 3], [1, -1], [1, 1], [1, -2], [1, 2], [1, -3], [1, 3]];

// Classes of the last two bytes, for UTF-8 text.
const rows = (text) => text.trim().split(/\s+/).flatMap((part) => { const [value, times = 1] = part.split('x').map(Number); return Array(times).fill(value); });
const UTF8_1 = rows(`0x9 4 4 0 0 4 0x18 8 12 16 12 12 20 12 16 24 28 12 12 32 12 36 12 44x10 32 32 24 40 28 12
  12 48 52 52 52 48 52 52 52 48 52 52 52 52 52 48 52 52 52 52 52 48 52 52 52 52 52 24 12 28 12 12
  12 56 60 60 60 56 60 60 60 56 60 60 60 60 60 56 60 60 60 60 60 56 60 60 60 60 60 24 12 28 12 0`)
  .concat(Array.from({ length: 128 }, (_, i) => (i < 64 ? 0 : 2) + i % 2));
const UTF8_2 = rows('0x33 1x15 2x10 1x7 2x26 1x6 3x26 1x4 0 0x96 2x32');
const SIGNED = rows('0 1x15 2x48 3x64 4x64 5x48 6x15 7');
const CONTEXT = [(a) => a & 63, (a) => a >> 2, (a, b) => UTF8_1[a] | UTF8_2[b], (a, b) => SIGNED[a] << 3 | SIGNED[b]];

// Ways to change a word: "prefix|change|suffix". ^ makes the first letter a capital, ^^ all of
// them, +n drops n letters from the start and -n from the end.
const CHANGES = `||~|| ~ || ~|+1|~|^| ~|| the ~ ||~s || ~|| of ~|^|~|| and ~|+2|~|-1|~, || ~||, ~ |^| ~|| in ~|| to ~e || ~||"~||.~||">~||
~|-3|~||]~|| for ~|+3|~|-2|~|| a ~|| that ~ |^|~||. ~.||~ ||, ~|+4|~|| with ~||'~|| from ~|| by ~|+5|~|+6|~ the ||~|-4|~||. The ~|^^|~|| on ~|| as ~|| is ~|-7|~|-1|ing ~||
	~||:~ ||. ~||ed ~|+9|~|+7|~|-6|~||(~|^|, ~|-8|~|| at ~||ly ~ the || of ~|-5|~|-9|~ |^|, ~|^|"~.||(~|^^| ~|^|">~||="~ ||.~.com/||~ the || of the ~|^|'~||. This ~||,~.|| ~|^|(~|^|.~|| not ~ ||="~||er ~ |^^| ~||al ~ |^^|~||='~|^^|"~|^|. ~ ||(~||ful ~ |^|. ~||ive ~||less ~|^^|'~||est ~ |^|.~|^^|">~ ||='~|^|,~||ize ~|^^|.~\u00a0||~ ||,~|^|="~|^^|="~||ous ~|^^|, ~|^|='~ |^|,~ |^^|="~ |^^|, ~|^^|,~|^^|(~|^^|. ~ |^^|.~|^^|='~ |^^|. ~ |^|="~ |^^|='~ |^|='`
  .split('~').map((change) => { const [prefix, how, suffix] = change.split('|'); return [new TextEncoder().encode(prefix), how, new TextEncoder().encode(suffix)]; });

function capital(word, at) {
  if (word[at] < 0xc0) { if (word[at] >= 97 && word[at] <= 122) word[at] ^= 32; return 1; }
  if (word[at] < 0xe0) { if (at + 1 < word.length) word[at + 1] ^= 32; return 2; }
  if (at + 2 < word.length) word[at + 2] ^= 5;
  return 3;
}

function changed(word, [prefix, how, suffix]) {
  if (how[0] === '+') word = word.slice(+how);
  else if (how[0] === '-') word = word.slice(0, Math.max(0, word.length + +how));
  else if (how) for (let at = 0; at < word.length;) { at += capital(word, at); if (how === '^') break; }
  return [...prefix, ...word, ...suffix];
}

const bad = () => { throw new Error('Damaged Brotli data'); };

/** Code lengths to a decoding table. A lone symbol takes no bits at all. */
function table(lengths) {
  const used = lengths.flatMap((length, symbol) => (length ? [symbol] : []));
  if (used.length < 2) return { only: used[0] ?? 0 };
  const count = new Array(16).fill(0);
  for (const symbol of used) count[lengths[symbol]]++;
  return { count, symbols: used.sort((a, b) => lengths[a] - lengths[b] || a - b) };
}

export function unbrotli(input, words, max = Infinity) {
  let at = 0, held = 0, have = 0;
  const fill = (n) => {
    while (have < n) {
      if (at > input.length + 4) bad();
      held |= (input[at++] ?? 0) << have;
      have += 8;
    }
  };
  const read = (n) => {
    if (!n) return 0;
    fill(n);
    const value = held & (2 ** n - 1);
    held >>>= n;
    have -= n;
    return value;
  };
  const pick = (codes) => {
    if (codes.only !== undefined) return codes.only;
    const { count, symbols } = codes;
    let code = 0, first = 0, index = 0;
    for (let length = 1; length < 16; length++) {
      code |= read(1);
      if (code - first < count[length]) return symbols[index + code - first];
      index += count[length];
      first = first + count[length] << 1;
      code <<= 1;
    }
    return bad();
  };
  const ranged = ([base, extra]) => base + read(extra);
  const align = () => { if (read(have & 7)) bad(); };

  function readCodes(size) {
    const skip = read(2), lengths = new Array(size).fill(0);
    if (skip === 1) {
      const n = read(2) + 1, bits = 32 - Math.clz32(size - 1), symbols = Array.from({ length: n }, () => read(bits));
      if (new Set(symbols).size < n || symbols.some((s) => s >= size)) bad();
      const shape = n === 4 && read(1) ? [1, 2, 3, 3] : [[1], [1, 1], [1, 2, 2], [2, 2, 2, 2]][n - 1];
      symbols.forEach((symbol, i) => { lengths[symbol] = shape[i]; });
      return table(lengths);
    }
    const meta = new Array(18).fill(0);
    let space = 32;
    for (let i = skip; i < 18 && space > 0; i++) {
      fill(4);
      const length = LENGTH_VALUE[held & 15];
      read(LENGTH_BITS[held & 15]);
      meta[LENGTH_ORDER[i]] = length;
      if (length) space -= 32 >> length;
    }
    if (space && meta.filter(Boolean).length !== 1) bad();
    const codes = table(meta);
    let last = 8, repeated = 0, repeat = 0;
    space = 32768;
    for (let i = 0; i < size && space > 0;) {
      const length = pick(codes);
      if (length < 16) {
        repeat = 0;
        lengths[i++] = length;
        if (length) { last = length; space -= 32768 >> length; }
        continue;
      }
      // Repeats in a row add up to one longer repeat.
      const value = length === 16 ? last : 0, extra = length - 14;
      if (repeated !== value) { repeat = 0; repeated = value; }
      const before = repeat;
      if (repeat) repeat = repeat - 2 << extra;
      repeat += read(extra) + 3;
      const more = repeat - before;
      if (i + more > size) bad();
      lengths.fill(value, i, i += more);
      if (value) space -= more << 15 - value;
    }
    if (space) bad();
    return table(lengths);
  }

  const readCount = () => { if (!read(1)) return 1; const n = read(3); return 2 ** n + read(n) + 1; };

  /** Which kind of block we are in, and how much of it is left. */
  function readBlocks() {
    const kinds = readCount();
    if (kinds < 2) return { kinds, kind: 0, left: Infinity };
    const kindCodes = readCodes(kinds + 2), sizeCodes = readCodes(26);
    return { kinds, kind: 0, before: 1, kindCodes, sizeCodes, left: ranged(BLOCK[pick(sizeCodes)]) };
  }
  const step = (blocks) => {
    if (!blocks.left) {
      const code = pick(blocks.kindCodes);
      const next = code === 0 ? blocks.before : code === 1 ? (blocks.kind + 1) % blocks.kinds : code - 2;
      blocks.before = blocks.kind;
      blocks.kind = next;
      blocks.left = ranged(BLOCK[pick(blocks.sizeCodes)]);
    }
    blocks.left--;
    return blocks.kind;
  };

  function readMap(size) {
    const trees = readCount(), map = new Array(size).fill(0);
    if (trees < 2) return { trees, map };
    const runs = read(1) ? read(4) + 1 : 0, codes = readCodes(trees + runs);
    for (let i = 0; i < size;) {
      const code = pick(codes);
      if (code && code <= runs) { i += 2 ** code + read(code); if (i > size) bad(); } else map[i++] = code && code - runs;
    }
    if (read(1)) {
      const front = Array.from({ length: 256 }, (_, i) => i);
      map.forEach((place, i) => { const [value] = front.splice(place, 1); front.unshift(value); map[i] = value; });
    }
    return { trees, map };
  }

  let out = new Uint8Array(65536), size = 0;
  const room = (more) => {
    if (size + more > max) throw new Error('Unpacks to too much data');
    if (size + more <= out.length) return;
    const bigger = new Uint8Array(Math.max(out.length * 2, size + more));
    bigger.set(out);
    out = bigger;
  };

  let window = 16;
  if (read(1)) {
    const n = read(3);
    if (n) window = 17 + n;
    else { const m = read(3); if (m === 1) bad(); window = m ? 8 + m : 17; }
  }
  window = 2 ** window - 16;
  const recent = [4, 11, 15, 16];

  for (let last = false; !last;) {
    last = !!read(1);
    if (last && read(1)) break;
    const digits = (read(2) + 4) % 7;
    if (!digits) {
      if (read(1)) bad();
      const n = read(2);
      let skip = 0;
      for (let i = 0; i < n; i++) skip += read(8) * 256 ** i;
      align();
      at += (n && skip + 1) - have / 8;
      held = have = 0;
      if (at > input.length) bad();
      continue;
    }
    let left = 1;
    for (let i = 0; i < digits; i++) left += read(4) * 16 ** i;
    room(left);
    if (!last && read(1)) {
      align();
      at -= have / 8;
      held = have = 0;
      if (at + left > input.length) bad();
      out.set(input.subarray(at, at += left), size);
      size += left;
      continue;
    }

    const literals = readBlocks(), commands = readBlocks(), distances = readBlocks();
    const postfix = read(2), direct = read(4) << postfix;
    const modes = Array.from({ length: literals.kinds }, () => CONTEXT[read(2)]);
    const literalMap = readMap(64 * literals.kinds), distanceMap = readMap(4 * distances.kinds);
    const codes = (n, alphabet) => Array.from({ length: n }, () => readCodes(alphabet));
    const literalCodes = codes(literalMap.trees, 256), commandCodes = codes(commands.kinds, 704);
    const distanceCodes = codes(distanceMap.trees, 16 + direct + (48 << postfix));

    while (left > 0) {
      const command = pick(commandCodes[step(commands)]), cell = command >> 6;
      const insertRange = INSERT[INSERT_CELL[cell] + (command >> 3 & 7)], copyRange = COPY[COPY_CELL[cell] + (command & 7)];
      const insert = ranged(insertRange), copy = ranged(copyRange);
      if (insert > left) bad();
      for (let i = 0; i < insert; i++) {
        const kind = step(literals);
        const context = modes[kind](size ? out[size - 1] : 0, size > 1 ? out[size - 2] : 0);
        out[size++] = pick(literalCodes[literalMap.map[64 * kind + context]]);
      }
      left -= insert;
      if (!left) break;

      let code = 0, distance;
      if (command >= 128) code = pick(distanceCodes[distanceMap.map[4 * step(distances) + Math.min(copy, 5) - 2]]);
      if (code < 16) distance = recent[RECENT[code][0]] + RECENT[code][1];
      else if (code < 16 + direct) distance = code - 15;
      else {
        const x = code - direct - 16, bits = 1 + (x >> postfix + 1), high = x >> postfix;
        distance = ((2 + (high & 1)) * 2 ** bits - 4 + read(bits)) * 2 ** postfix + (x & 2 ** postfix - 1) + direct + 1;
      }
      if (distance < 1) bad();
      const reach = Math.min(window, size);
      if (distance <= reach) {
        if (code) { recent.unshift(distance); recent.pop(); }
        if (copy > left) bad();
        for (let i = 0; i < copy; i++, size++) out[size] = out[size - distance];
        left -= copy;
      } else {
        // Too far back means a word from the list.
        const bits = WORD_BITS[copy], number = distance - reach - 1, change = CHANGES[Math.floor(number / 2 ** bits)];
        if (!bits || !change) bad();
        const from = WORD_START[copy] + (number % 2 ** bits) * copy;
        const word = changed(Uint8Array.from(words.subarray(from, from + copy)), change);
        if (word.length > left) bad();
        out.set(word, size);
        size += word.length;
        left -= word.length;
      }
    }
  }
  if (at - (have >> 3) > input.length) bad();
  return out.slice(0, size);
}
