import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";

// Small in-memory LRU with TTL. The only state the service keeps; losing it costs one regeneration.

export class LruCache<V> {
  private readonly map = new Map<string, { value: V; expires: number }>();

  /**
   * With `file`, entries are loaded on start and written on every set (atomic rename), so a
   * restart or deploy does not throw away paid-for generations.
   */
  constructor(
    private readonly max = 100,
    private readonly ttlMs = 24 * 60 * 60 * 1000,
    private readonly file?: string,
  ) {
    if (file && existsSync(file)) {
      try {
        const entries = JSON.parse(readFileSync(file, "utf8")) as [string, { value: V; expires: number }][];
        const now = Date.now();
        for (const [k, v] of entries) if (v.expires > now) this.map.set(k, v);
      } catch {
        // A corrupt cache file only costs regenerations; start empty.
      }
    }
  }

  get(key: string): V | undefined {
    const hit = this.map.get(key);
    if (!hit) return undefined;
    if (hit.expires < Date.now()) {
      this.map.delete(key);
      return undefined;
    }
    this.map.delete(key);
    this.map.set(key, hit);
    return hit.value;
  }

  set(key: string, value: V): void {
    this.map.delete(key);
    this.map.set(key, { value, expires: Date.now() + this.ttlMs });
    while (this.map.size > this.max) this.map.delete(this.map.keys().next().value as string);
    this.persist();
  }

  private persist(): void {
    if (!this.file) return;
    try {
      const tmp = `${this.file}.tmp`;
      writeFileSync(tmp, JSON.stringify([...this.map.entries()]), { mode: 0o600 });
      renameSync(tmp, this.file);
    } catch {
      // Persistence is best-effort; the in-memory cache still works.
    }
  }

  get size(): number {
    return this.map.size;
  }
}

/** Process-wide cap on uncached model calls per UTC day, to protect the API credit. */
export class DailyBudget {
  private day = "";
  private used = 0;

  constructor(readonly limit: number) {}

  tryConsume(now = new Date()): boolean {
    const day = now.toISOString().slice(0, 10);
    if (day !== this.day) {
      this.day = day;
      this.used = 0;
    }
    if (this.used >= this.limit) return false;
    this.used++;
    return true;
  }

  get remaining(): number {
    return Math.max(0, this.limit - this.used);
  }
}
