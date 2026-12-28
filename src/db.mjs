import { compact } from './compact.mjs';
import { encodeWrite, replay } from './log.mjs';
import { canonicalUri } from './uri.mjs';

// The largest paste seen to work on Spotify was 1,500 rows.
const PASTE_ROWS = 1000;

/**
 * Key-value store over an append-only list of rows.
 *   read()                   -> all rows, in order
 *   append(rows, landed)     -> adds rows or URIs; resolves true once `landed()` does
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
      if (add.length && !(await this.#store.append(add, async () => (await missing()).length === 0))) {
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
      while (writes.length) {
        const batch = [];
        let size = 0;
        while (writes.length && (!batch.length || size + writes[0].rows.length <= PASTE_ROWS)) {
          size += writes[0].rows.length;
          batch.push(writes.shift());
        }
        const landed = async () => (await this.refresh(), batch.every((w) => this.#state.complete.has(w.id)));
        if (!(await this.#store.append(batch.flatMap((w) => w.rows), landed))) {
          throw new Error(`The write to ${batch.map((w) => `"${w.key}"`).join(', ')} was not confirmed by Spotify. It may still arrive; check with refresh.`);
        }
      }
    });
  }

  /** One at a time: writes share a clipboard, and each needs the next number. */
  #exclusive(run) {
    const result = this.#queue.then(run);
    this.#queue = result.catch(() => {});
    return result;
  }
}
