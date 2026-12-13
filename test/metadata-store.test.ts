import { randomBytes, randomInt } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MemoryMetadataStore } from '../src/meta/memory.js';
import { PostgresMetadataStore } from '../src/meta/postgres.js';
import type { MetadataStore, NewEntry } from '../src/meta/types.js';

/**
 * One contract, two stores. The memory store always runs; the Postgres store runs when
 * DATABASE_URL points at a database it may create tables in. Each run uses fresh random
 * repository ids, so it never collides with existing rows.
 */
const stores: [string, (() => MetadataStore) | null][] = [
  ['memory', () => new MemoryMetadataStore()],
  ['postgres', process.env.DATABASE_URL ? () => new PostgresMetadataStore(process.env.DATABASE_URL!) : null],
];

const storageKey = () => randomBytes(32).toString('hex');

for (const [name, create] of stores) {
  describe.skipIf(!create)(`${name} metadata store`, () => {
    let store: MetadataStore;
    let repoId: number;
    let otherRepoId: number;

    const entry = (overrides: Partial<NewEntry> = {}): NewEntry => ({
      repoId,
      tool: 'turbo',
      scopeRef: 'refs/heads/main',
      hash: 'abc123',
      storageKey: storageKey(),
      size: 10,
      durationMs: 500,
      tag: null,
      gitSha: null,
      dirtyHash: null,
      ...overrides,
    });

    beforeAll(async () => {
      store = create!();
      await store.init();
      await store.init(); // migrations are idempotent
      repoId = randomInt(1_000_000_000, 2_000_000_000);
      otherRepoId = repoId + 1;
      await store.upsertRepo({ githubRepoId: repoId, githubOwnerId: 7, fullName: `acme/r${repoId}` });
      await store.upsertRepo({ githubRepoId: otherRepoId, githubOwnerId: 7, fullName: `acme/r${otherRepoId}` });
      await store.upsertRepo({ githubRepoId: repoId, githubOwnerId: 7, fullName: `acme/r${repoId}` });
    });

    afterAll(async () => {
      await store?.close();
    });

    it('keeps the first writer for a (repo, tool, scope, hash)', async () => {
      const first = entry({ hash: 'f1', tag: 'first' });
      expect(await store.insertEntry(first)).toBe('created');
      expect(await store.insertEntry(entry({ hash: 'f1', tag: 'second' }))).toBe('exists');
      const found = await store.findEntry(repoId, 'turbo', ['refs/heads/main'], 'f1');
      expect(found).toMatchObject({ storageKey: first.storageKey, tag: 'first', size: 10, durationMs: 500, hitCount: 0 });
      expect(found?.createdAt).toBeInstanceOf(Date);
    });

    it('resolves scopes in the order given', async () => {
      await store.insertEntry(entry({ hash: 's1', scopeRef: 'refs/heads/main', tag: 'main' }));
      await store.insertEntry(entry({ hash: 's1', scopeRef: 'refs/heads/feat', tag: 'feat' }));
      const featFirst = await store.findEntry(repoId, 'turbo', ['refs/heads/feat', 'refs/heads/main'], 's1');
      expect(featFirst?.tag).toBe('feat');
      const mainFirst = await store.findEntry(repoId, 'turbo', ['refs/heads/main', 'refs/heads/feat'], 's1');
      expect(mainFirst?.tag).toBe('main');
      expect(await store.findEntry(repoId, 'turbo', ['refs/heads/other'], 's1')).toBeNull();
    });

    it('separates repositories and tools', async () => {
      await store.insertEntry(entry({ hash: 'iso' }));
      expect(await store.findEntry(otherRepoId, 'turbo', ['refs/heads/main'], 'iso')).toBeNull();
      expect(await store.findEntry(repoId, 'nx', ['refs/heads/main'], 'iso')).toBeNull();
    });

    it('looks up many hashes at once, honouring scope order', async () => {
      await store.insertEntry(entry({ hash: 'm1', scopeRef: 'refs/heads/main', tag: 'main' }));
      await store.insertEntry(entry({ hash: 'm1', scopeRef: 'refs/pull/1/merge', tag: 'pr' }));
      await store.insertEntry(entry({ hash: 'm2', scopeRef: 'refs/heads/main', tag: 'main' }));
      const found = await store.findEntries(repoId, 'turbo', ['refs/pull/1/merge', 'refs/heads/main'], ['m1', 'm2', 'm3']);
      expect([...found.keys()].sort()).toEqual(['m1', 'm2']);
      expect(found.get('m1')?.tag).toBe('pr');
      expect(found.get('m2')?.tag).toBe('main');
    });

    it('lets two scopes share one blob', async () => {
      const shared = storageKey();
      expect(await store.insertEntry(entry({ hash: 'b1', scopeRef: 'refs/heads/main', storageKey: shared }))).toBe('created');
      expect(await store.insertEntry(entry({ hash: 'b1', scopeRef: 'refs/heads/feat', storageKey: shared }))).toBe('created');
    });

    it('counts accesses', async () => {
      await store.insertEntry(entry({ hash: 't1' }));
      const found = (await store.findEntry(repoId, 'turbo', ['refs/heads/main'], 't1'))!;
      await store.touchEntry(found);
      await store.touchEntry(found);
      const after = (await store.findEntry(repoId, 'turbo', ['refs/heads/main'], 't1'))!;
      expect(after.hitCount).toBe(2);
      expect(after.lastAccessedAt.getTime()).toBeGreaterThanOrEqual(found.lastAccessedAt.getTime());
    });

    it('computes stats from server-observed events only', async () => {
      const statsRepo = otherRepoId;
      await store.insertEntry(entry({ repoId: statsRepo, hash: 'st1', size: 100 }));
      await store.insertEntry(entry({ repoId: statsRepo, hash: 'st2', size: 50 }));
      await store.recordEvents([
        { repoId: statsRepo, tool: 'turbo', hash: 'st1', kind: 'put', origin: 'server', durationMs: 900, sessionId: null },
        { repoId: statsRepo, tool: 'turbo', hash: 'st1', kind: 'hit', origin: 'server', durationMs: 900, sessionId: null },
        { repoId: statsRepo, tool: 'nx', hash: 'st2', kind: 'hit', origin: 'server', durationMs: null, sessionId: null },
        { repoId: statsRepo, tool: 'turbo', hash: 'zz', kind: 'miss', origin: 'server', durationMs: null, sessionId: null },
        { repoId: statsRepo, tool: 'turbo', hash: 'st1', kind: 'hit', origin: 'client_remote', durationMs: 900, sessionId: 's' },
      ]);
      expect(await store.stats(statsRepo)).toEqual({
        entries: 2,
        storedBytes: 150,
        hits: 2,
        misses: 1,
        uploads: 1,
        timeSavedMs: 900,
      });
    });

    it('accepts an empty event batch', async () => {
      await expect(store.recordEvents([])).resolves.toBeUndefined();
    });

    it('rejects entries for unknown repositories', async () => {
      await expect(store.insertEntry(entry({ repoId: repoId + 999_999 }))).rejects.toThrow();
    });
  });
}
