import { compact } from './compact.mjs';
import { encodeWrite, replay } from './log.mjs';

/**
 * Key-value store over an append-only list of rows.
 *   read()                   -> all rows, in order
 *   append(rows, landed)     -> adds rows; resolves true once `landed()` does
 *   load(), removeAt()       -> only for compact(); see compact.mjs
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
  stats() { return { ...this.#state.stats }; }

  put(key, value) {
    if (value === undefined) return Promise.reject(new Error('Cannot store undefined; use delete()'));
    return this.#write({ key, value });
  }

  async delete(key) {
    if (!this.has(key)) return false;
    await this.#write({ key });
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

  #write(entry) {
    return this.#exclusive(async () => {
      await this.refresh();
      const { id, rows } = encodeWrite({ ...entry, seq: this.#state.maxSeq + 1 });
      const landed = async () => (await this.refresh(), this.#state.complete.has(id));
      if (!(await this.#store.append(rows, landed))) {
        throw new Error(`The write to "${entry.key}" was not confirmed by Spotify. It may still arrive; check with refresh.`);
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
