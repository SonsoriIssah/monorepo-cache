export type Tool = 'turbo' | 'nx';

export interface RepoIdentity {
  githubRepoId: number;
  githubOwnerId: number;
  fullName: string;
}

export interface EntryMeta {
  size: number;
  durationMs: number | null;
  tag: string | null;
  gitSha: string | null;
  dirtyHash: string | null;
}

export interface NewEntry extends EntryMeta {
  repoId: number;
  tool: Tool;
  scopeRef: string;
  hash: string;
  storageKey: string;
}

export interface CacheEntry extends NewEntry {
  createdAt: Date;
  lastAccessedAt: Date;
  hitCount: number;
}

export type InsertResult = 'created' | 'exists';

/** `server` events are what this server observed; `client_*` are what turbo reported. */
export type EventOrigin = 'server' | 'client_local' | 'client_remote';

export interface CacheEventRecord {
  repoId: number;
  tool: Tool;
  hash: string;
  kind: 'hit' | 'miss' | 'put';
  origin: EventOrigin;
  durationMs: number | null;
  sessionId: string | null;
}

export interface RepoStats {
  entries: number;
  storedBytes: number;
  hits: number;
  misses: number;
  uploads: number;
  /** Sum of the recorded task duration of every artifact served: build time the cache skipped. */
  timeSavedMs: number;
}

export interface MetadataStore {
  init(): Promise<void>;
  upsertRepo(repo: RepoIdentity): Promise<void>;
  /** First entry found, trying scopes in the order given. */
  findEntry(repoId: number, tool: Tool, scopes: readonly string[], hash: string): Promise<CacheEntry | null>;
  findEntries(repoId: number, tool: Tool, scopes: readonly string[], hashes: readonly string[]): Promise<Map<string, CacheEntry>>;
  /** First writer wins: an existing (repo, tool, scope, hash) row is never replaced. */
  insertEntry(entry: NewEntry): Promise<InsertResult>;
  touchEntry(entry: CacheEntry): Promise<void>;
  recordEvents(events: readonly CacheEventRecord[]): Promise<void>;
  stats(repoId: number): Promise<RepoStats>;
  close(): Promise<void>;
}
