import type {
  CacheEntry,
  CacheEventRecord,
  InsertResult,
  MetadataStore,
  NewEntry,
  RepoIdentity,
  RepoStats,
  Tool,
} from './types.js';

/** In-process metadata store for tests and zero-setup local runs. Not durable. */
export class MemoryMetadataStore implements MetadataStore {
  readonly repos = new Map<number, RepoIdentity>();
  readonly events: CacheEventRecord[] = [];
  private readonly entries = new Map<string, CacheEntry>();

  async init(): Promise<void> {}

  async upsertRepo(repo: RepoIdentity): Promise<void> {
    this.repos.set(repo.githubRepoId, { ...repo });
  }

  async findEntry(repoId: number, tool: Tool, scopes: readonly string[], hash: string): Promise<CacheEntry | null> {
    for (const scope of scopes) {
      const entry = this.entries.get(key(repoId, tool, scope, hash));
      if (entry) return { ...entry };
    }
    return null;
  }

  async findEntries(repoId: number, tool: Tool, scopes: readonly string[], hashes: readonly string[]) {
    const found = new Map<string, CacheEntry>();
    for (const hash of hashes) {
      const entry = await this.findEntry(repoId, tool, scopes, hash);
      if (entry) found.set(hash, entry);
    }
    return found;
  }

  async insertEntry(entry: NewEntry): Promise<InsertResult> {
    if (!this.repos.has(entry.repoId)) throw new Error(`unknown repo ${entry.repoId}`);
    const k = key(entry.repoId, entry.tool, entry.scopeRef, entry.hash);
    if (this.entries.has(k)) return 'exists';
    const now = new Date();
    this.entries.set(k, { ...entry, createdAt: now, lastAccessedAt: now, hitCount: 0 });
    return 'created';
  }

  async touchEntry(entry: CacheEntry): Promise<void> {
    const current = this.entries.get(key(entry.repoId, entry.tool, entry.scopeRef, entry.hash));
    if (current) {
      current.lastAccessedAt = new Date();
      current.hitCount += 1;
    }
  }

  async recordEvents(events: readonly CacheEventRecord[]): Promise<void> {
    this.events.push(...events);
  }

  async stats(repoId: number): Promise<RepoStats> {
    let entries = 0;
    let storedBytes = 0;
    for (const entry of this.entries.values()) {
      if (entry.repoId !== repoId) continue;
      entries++;
      storedBytes += entry.size;
    }
    const server = this.events.filter((e) => e.repoId === repoId && e.origin === 'server');
    return {
      entries,
      storedBytes,
      hits: server.filter((e) => e.kind === 'hit').length,
      misses: server.filter((e) => e.kind === 'miss').length,
      uploads: server.filter((e) => e.kind === 'put').length,
      timeSavedMs: server.filter((e) => e.kind === 'hit').reduce((sum, e) => sum + (e.durationMs ?? 0), 0),
    };
  }

  async close(): Promise<void> {}
}

function key(repoId: number, tool: Tool, scope: string, hash: string): string {
  return `${repoId}\u0000${tool}\u0000${scope}\u0000${hash}`;
}
