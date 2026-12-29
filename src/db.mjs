import { compact } from './compact.mjs';
import { encodeWrite, replay } from './log.mjs';
import { canonicalUri, toUri } from './uri.mjs';

/** Spotify never adds a paste that is too big: 120 KB still worked and 142 KB didn't, however many songs it was. */
const PASTE_BYTES = 100_000;

/** Splits groups of rows or URIs into pastes. A group is only cut if it can't fit in one. */
export function intoPastes(groups, most = PASTE_BYTES) {
  const pastes = [];
  let size = Infinity;
  const add = (items, bytes) => {
    if (size + bytes > most) { pastes.push([]); size = 0; }
    pastes.at(-1).push(...items);
    size += bytes;
  };
  for (const group of groups) {
    const sizes = group.map((item) => (typeof item === 'string' ? item : toUri(item)).length + 1);
    const all = sizes.reduce((a, b) => a + b, 0);
    if (all <= most) add(group, all);
    else group.forEach((item, i) => add([item], sizes[i]));
  }
  return pastes;
}

/**
 * Key-value store over an append-only list of rows.
 *   read()                   -> all rows, in order
 *   append(rows, landed, of) -> adds rows or URIs; resolves true once `landed()` does. `of` is { part, parts }
 *   count()                  -> how many items there are, if that is quicker than read()
 *   load(), removeAt()       -> only for compact() and restore(); see compact.mjs
 */
export class SpoDB {
  #store; #state = replay([]); #queue = Promise.resolve();

  constructor(store) { this.#store = store; }

  async refresh() {
    this.#state = replay(await this.#store.read());
    return this;
  }

  get(key) { return structuredClone(this.#state.data.get(key)); }
  has(key) { return this.#state.data.has(key); }
  scan(prefix = '') {
    return [...this.#state.data].filter(([k]) => k.startsWith(prefix))
      .sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, v]) => [k, structuredClone(v)]);
  }
  /** The rows a value is stored in. */
  rows(key) {
    const w = this.has(key) && this.#state.latest.get(key);
    return w ? Array.from({ length: w.total }, (_, i) => ({ title: w.chunks.get(i), duration: w.seq, position: w.position })) : [];
  }
  /** Whether a value is in the older kind of rows, which count from 0. */
  isOld(key) { return this.has(key) && this.#state.latest.get(key).old; }
  stats() { return { ...this.#state.stats }; }

  put(key, value) {
    if (value === undefined) return Promise.reject(new Error('Cannot store undefined; use delete()'));
    return this.writeMany([{ key, value }]);
  }

  async delete(key) {
    if (!this.has(key)) return false;
    await this.writeMany([{ key }]);
    return true;
  }

  /** Rows compact() would remove right now. */
  garbage() { return this.#state.garbage.superseded.length + this.#state.garbage.markers.length; }

  /** Permanently removes dead rows; returns how many. Options as in compact.mjs. */
  compact(options) {
    return this.#exclusive(async () => {
      try { return await compact(this.#store, options); } finally { await this.refresh().catch(() => {}); }
    });
  }

  /**
   * Adds back the backed-up items the playlist lacks; returns how many. Items
   * already there are skipped, or Spotify would stop to ask about duplicates.
   */
  async restore(uris) {
    const wanted = [...new Set(uris.map(canonicalUri))];
    return this.#exclusive(async () => {
      const missing = async () => {
        const present = new Set((await this.#store.load()).uris.filter(Boolean).map(canonicalUri));
        return wanted.filter((uri) => !present.has(uri));
      };
      const add = await missing();
      if (!(await this.#paste([add], async () => (await missing()).length === 0))) {
        throw new Error('Not every row was confirmed by Spotify. Run restore again to add the rest.');
      }
      await this.refresh();
      return add.length;
    });
  }

  /**
   * Several puts, and deletes for entries without a value, in as few pastes as
   * possible. Each entry is atomic; the group as a whole is not.
   */
  writeMany(entries) {
    return this.#exclusive(async () => {
      await this.refresh();
      const writes = entries.map((entry, i) => ({ key: entry.key, ...encodeWrite({ ...entry, seq: this.#state.maxSeq + 1 + i }) }));
      const landed = async () => (await this.refresh(), writes.every((w) => this.#state.complete.has(w.id)));
      if (!(await this.#paste(writes.map((w) => w.rows), landed))) {
        throw new Error(`The write to ${writes.map((w) => `"${w.key}"`).join(', ')} was not confirmed by Spotify. It may still arrive; check with refresh.`);
      }
    });
  }

  /** Resolves true once everything is there. All but the last paste are only counted, which takes one request instead of the whole playlist. */
  async #paste(groups, landed) {
    const pastes = intoPastes(groups.filter((g) => g.length));
    const count = async () => (this.#store.count ? this.#store.count() : (await this.#store.read()).length);
    for (const [i, items] of pastes.entries()) {
      const last = i === pastes.length - 1, before = last ? 0 : await count();
      const arrived = last ? landed : async () => (await count()) - before >= items.length;
      if (!(await this.#store.append(items, arrived, { part: i + 1, parts: pastes.length }))) return false;
    }
    return true;
  }

  /** One at a time: writes share a clipboard, and each needs the next number. */
  #exclusive(run) {
    const result = this.#queue.then(run);
    this.#queue = result.catch(() => {});
    return result;
  }
}
