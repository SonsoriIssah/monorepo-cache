import type { Readable } from 'node:stream';
import type { FastifyBaseLogger } from 'fastify';
import type { Principal } from './auth/scopes.js';
import type { CacheEntry, CacheEventRecord, EntryMeta, InsertResult, MetadataStore, Tool } from './meta/types.js';
import type { BlobReader, BlobStore } from './storage/blob-store.js';

export interface FetchedArtifact {
  entry: CacheEntry;
  reader: BlobReader;
}

/** Protocol-neutral cache operations shared by the Turborepo and Nx routes. */
export class CacheService {
  constructor(
    private readonly blobs: BlobStore,
    private readonly meta: MetadataStore,
    private readonly log: FastifyBaseLogger,
  ) {}

  lookup(principal: Principal, tool: Tool, hash: string): Promise<CacheEntry | null> {
    return this.meta.findEntry(principal.repoId, tool, principal.readScopes, hash);
  }

  lookupMany(principal: Principal, tool: Tool, hashes: readonly string[]): Promise<Map<string, CacheEntry>> {
    return this.meta.findEntries(principal.repoId, tool, principal.readScopes, hashes);
  }

  /** True if this principal's own write scope already holds the hash. */
  async existsInWriteScope(principal: Principal, tool: Tool, hash: string): Promise<boolean> {
    if (!principal.writeScope) return false;
    return (await this.meta.findEntry(principal.repoId, tool, [principal.writeScope], hash)) !== null;
  }

  /** Opens an artifact for download. Null means a miss. Records the hit or miss. */
  async fetch(principal: Principal, tool: Tool, hash: string): Promise<FetchedArtifact | null> {
    const entry = await this.lookup(principal, tool, hash);
    if (!entry) {
      this.record(principal, tool, hash, 'miss', null);
      return null;
    }
    const reader = await this.blobs.openRead(entry.storageKey);
    if (!reader) {
      this.log.error({ repo: principal.repo, tool, hash, storageKey: entry.storageKey }, 'entry points at a missing blob; serving a miss');
      this.record(principal, tool, hash, 'miss', null);
      return null;
    }
    this.record(principal, tool, hash, 'hit', entry.durationMs);
    this.meta.touchEntry(entry).catch((err: unknown) => this.log.warn({ err }, 'failed to update last access'));
    return { entry, reader };
  }

  /**
   * Stores an upload in the principal's write scope. The blob is fully written and
   * verified before the entry is inserted, so a reader never sees a partial artifact.
   */
  async store(
    principal: Principal,
    tool: Tool,
    hash: string,
    body: Readable,
    /** Null for a chunked upload. */
    contentLength: number | null,
    meta: Omit<EntryMeta, 'size'>,
  ): Promise<InsertResult> {
    if (!principal.writeScope) throw new Error('read-only principal cannot store artifacts');
    const blob = await this.blobs.write(body, contentLength);
    const result = await this.meta.insertEntry({
      repoId: principal.repoId,
      tool,
      scopeRef: principal.writeScope,
      hash,
      storageKey: blob.storageKey,
      size: blob.size,
      ...meta,
    });
    if (result === 'created') this.record(principal, tool, hash, 'put', meta.durationMs);
    return result;
  }

  recordClientEvents(events: CacheEventRecord[]): Promise<void> {
    return this.meta.recordEvents(events);
  }

  /** Fire-and-forget: analytics must never slow down or fail a cache request. */
  private record(principal: Principal, tool: Tool, hash: string, kind: CacheEventRecord['kind'], durationMs: number | null): void {
    this.meta
      .recordEvents([{ repoId: principal.repoId, tool, hash, kind, origin: 'server', durationMs, sessionId: null }])
      .catch((err: unknown) => this.log.warn({ err }, 'failed to record cache event'));
  }
}
