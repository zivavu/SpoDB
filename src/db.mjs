import { encodeWrite, replay } from './log.mjs';

/**
 * Key-value store over an append-only list of rows.
 *   read()                   -> all rows, in order
 *   append(rows, landed)     -> adds rows; resolves true once `landed()` does
 */
export class SpoDB {
  #read; #append; #state = replay([]); #queue = Promise.resolve();

  constructor({ read, append }) {
    this.#read = read;
    this.#append = append;
  }

  async refresh() {
    this.#state = replay(await this.#read());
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

  /** One at a time: writes share a clipboard, and each needs the next number. */
  #write(entry) {
    const run = async () => {
      await this.refresh();
      const { id, rows } = encodeWrite({ ...entry, seq: this.#state.maxSeq + 1 });
      const landed = async () => (await this.refresh(), this.#state.complete.has(id));
      if (!(await this.#append(rows, landed))) {
        throw new Error(`The write to "${entry.key}" was not confirmed by Spotify. It may still arrive; check with refresh.`);
      }
    };
    const result = this.#queue.then(run);
    this.#queue = result.catch(() => {});
    return result;
  }
}
