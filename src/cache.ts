/**
 * A small LRU cache of promises with a TTL. Loads for the same key share one promise;
 * a load that fails is dropped so the next call tries again.
 */
export class TtlCache {
  readonly #entries = new Map<string, { value: Promise<unknown>; exp: number }>();

  constructor(
    readonly maxEntries = 5_000,
    readonly ttlMs = 10 * 60_000,
  ) {}

  get size() {
    return this.#entries.size;
  }

  get<T>(key: string, load: () => Promise<T>): Promise<T> {
    const now = Date.now();
    const hit = this.#entries.get(key);
    this.#entries.delete(key);
    if (hit && hit.exp > now) {
      this.#entries.set(key, hit); // most recently used goes last
      return hit.value as Promise<T>;
    }

    const entry = { value: load(), exp: now + this.ttlMs };
    this.#entries.set(key, entry);
    if (this.#entries.size > this.maxEntries) {
      this.#entries.delete(this.#entries.keys().next().value!);
    }
    entry.value.catch(() => {
      if (this.#entries.get(key) === entry) this.#entries.delete(key);
    });
    return entry.value as Promise<T>;
  }
}
