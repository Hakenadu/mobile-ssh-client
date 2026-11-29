import { Backend } from '../core/backend';

/** Short-lived cache of directory listings for path completion. */
export class DirCache {
  private cache = new Map<string, { at: number; entries: Promise<{ name: string; dir: boolean }[]> }>();

  constructor(
    private backend: Backend,
    private connId: string,
    private ttlMs = 8000,
  ) {}

  list(dir: string) {
    const hit = this.cache.get(dir);
    if (hit && Date.now() - hit.at < this.ttlMs) return hit.entries;
    const entries = this.backend
      .list(this.connId, dir)
      .then((l) => l.map((e) => ({ name: e.name, dir: e.kind === 'dir' || e.targetIsDir })));
    entries.catch(() => this.cache.delete(dir));
    this.cache.set(dir, { at: Date.now(), entries });
    return entries;
  }

  clear() {
    this.cache.clear();
  }
}
