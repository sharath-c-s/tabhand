/** Insertion-ordered cache of rendered pages. Bounded by entry count, total characters and age, so a few large pages cannot hold the daemon's memory. */
export interface PageCacheLimits {
  maxEntries: number;
  maxChars: number;
  maxAgeMs: number;
}

export interface PageCache<V extends { body: string }> {
  /** The live entry, or undefined when it is missing or older than maxAgeMs. */
  get(key: string): (V & { at: number }) | undefined;
  set(key: string, value: V): void;
  readonly size: number;
  /** Characters held in entry bodies. */
  readonly chars: number;
}

export function createPageCache<V extends { body: string }>(limits: PageCacheLimits, now: () => number = Date.now): PageCache<V> {
  const map = new Map<string, V & { at: number }>();
  let chars = 0;
  const drop = (key: string): void => {
    const e = map.get(key);
    if (e) chars -= e.body.length;
    map.delete(key);
  };
  /** Re-setting a key moves it to the end, so the map order is the age order and the oldest entry is always first. */
  function evict(): void {
    const t = now();
    for (const [k, e] of map) {
      if (t - e.at < limits.maxAgeMs) break;
      drop(k);
    }
    while (map.size > 0 && (map.size > limits.maxEntries || chars > limits.maxChars)) drop(map.keys().next().value!);
  }
  return {
    get(key) {
      const e = map.get(key);
      if (!e) return undefined;
      if (now() - e.at >= limits.maxAgeMs) {
        drop(key);
        return undefined;
      }
      return e;
    },
    set(key, value) {
      drop(key);
      map.set(key, { ...value, at: now() });
      chars += value.body.length;
      evict();
    },
    get size() {
      return map.size;
    },
    get chars() {
      return chars;
    },
  };
}
