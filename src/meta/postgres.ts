import pg from 'pg';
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

const MIGRATIONS: { version: number; sql: string }[] = [
  {
    version: 1,
    sql: `
      CREATE TABLE repos (
        github_repo_id  bigint PRIMARY KEY,
        github_owner_id bigint NOT NULL,
        full_name       text   NOT NULL,
        created_at      timestamptz NOT NULL DEFAULT now(),
        updated_at      timestamptz NOT NULL DEFAULT now()
      );

      CREATE TABLE blobs (
        storage_key text PRIMARY KEY CHECK (storage_key ~ '^[0-9a-f]{64}$'),
        size_bytes  bigint NOT NULL CHECK (size_bytes >= 0),
        created_at  timestamptz NOT NULL DEFAULT now()
      );

      CREATE TABLE cache_entries (
        id               bigserial PRIMARY KEY,
        repo_id          bigint NOT NULL REFERENCES repos (github_repo_id) ON DELETE CASCADE,
        tool             text   NOT NULL CHECK (tool IN ('turbo', 'nx')),
        scope_ref        text   NOT NULL,
        artifact_hash    text   NOT NULL,
        storage_key      text   NOT NULL REFERENCES blobs (storage_key),
        size_bytes       bigint NOT NULL,
        duration_ms      integer,
        tag              text,
        git_sha          text,
        dirty_hash       text,
        created_at       timestamptz NOT NULL DEFAULT now(),
        last_accessed_at timestamptz NOT NULL DEFAULT now(),
        hit_count        bigint NOT NULL DEFAULT 0,
        UNIQUE (repo_id, tool, scope_ref, artifact_hash)
      );
      CREATE INDEX cache_entries_lru ON cache_entries (repo_id, last_accessed_at);
      CREATE INDEX cache_entries_storage_key ON cache_entries (storage_key);

      CREATE TABLE cache_events (
        id            bigserial PRIMARY KEY,
        repo_id       bigint NOT NULL,
        tool          text   NOT NULL CHECK (tool IN ('turbo', 'nx')),
        artifact_hash text   NOT NULL,
        kind          text   NOT NULL CHECK (kind IN ('hit', 'miss', 'put')),
        origin        text   NOT NULL CHECK (origin IN ('server', 'client_local', 'client_remote')),
        duration_ms   integer,
        session_id    text,
        created_at    timestamptz NOT NULL DEFAULT now()
      );
      CREATE INDEX cache_events_repo_time ON cache_events (repo_id, created_at);
    `,
  },
];

/** Any fixed number works; it only serialises concurrent migration runs. */
const MIGRATION_LOCK_ID = 7_262_011;

const ENTRY_COLUMNS = `repo_id, tool, scope_ref, artifact_hash, storage_key, size_bytes, duration_ms, tag,
  git_sha, dirty_hash, created_at, last_accessed_at, hit_count`;

export class PostgresMetadataStore implements MetadataStore {
  private readonly pool: pg.Pool;

  constructor(connectionString: string) {
    this.pool = new pg.Pool({ connectionString, max: 10 });
  }

  async init(): Promise<void> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query('SELECT pg_advisory_xact_lock($1)', [MIGRATION_LOCK_ID]);
      await client.query(
        'CREATE TABLE IF NOT EXISTS schema_migrations (version integer PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())',
      );
      const { rows } = await client.query<{ version: number }>('SELECT version FROM schema_migrations');
      const applied = new Set(rows.map((r) => r.version));
      for (const migration of MIGRATIONS) {
        if (applied.has(migration.version)) continue;
        await client.query(migration.sql);
        await client.query('INSERT INTO schema_migrations (version) VALUES ($1)', [migration.version]);
      }
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
  }

  async upsertRepo(repo: RepoIdentity): Promise<void> {
    await this.pool.query(
      `INSERT INTO repos (github_repo_id, github_owner_id, full_name) VALUES ($1, $2, $3)
       ON CONFLICT (github_repo_id) DO UPDATE
         SET github_owner_id = EXCLUDED.github_owner_id, full_name = EXCLUDED.full_name, updated_at = now()
       WHERE repos.full_name <> EXCLUDED.full_name OR repos.github_owner_id <> EXCLUDED.github_owner_id`,
      [repo.githubRepoId, repo.githubOwnerId, repo.fullName],
    );
  }

  async findEntry(repoId: number, tool: Tool, scopes: readonly string[], hash: string): Promise<CacheEntry | null> {
    const { rows } = await this.pool.query(
      `SELECT ${ENTRY_COLUMNS} FROM cache_entries
       WHERE repo_id = $1 AND tool = $2 AND artifact_hash = $3 AND scope_ref = ANY($4::text[])
       ORDER BY array_position($4::text[], scope_ref)
       LIMIT 1`,
      [repoId, tool, hash, scopes],
    );
    return rows[0] ? toEntry(rows[0]) : null;
  }

  async findEntries(repoId: number, tool: Tool, scopes: readonly string[], hashes: readonly string[]) {
    const found = new Map<string, CacheEntry>();
    if (hashes.length === 0) return found;
    const { rows } = await this.pool.query(
      `SELECT DISTINCT ON (artifact_hash) ${ENTRY_COLUMNS} FROM cache_entries
       WHERE repo_id = $1 AND tool = $2 AND artifact_hash = ANY($3::text[]) AND scope_ref = ANY($4::text[])
       ORDER BY artifact_hash, array_position($4::text[], scope_ref)`,
      [repoId, tool, hashes, scopes],
    );
    for (const row of rows) {
      const entry = toEntry(row);
      found.set(entry.hash, entry);
    }
    return found;
  }

  async insertEntry(entry: NewEntry): Promise<InsertResult> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(
        'INSERT INTO blobs (storage_key, size_bytes) VALUES ($1, $2) ON CONFLICT (storage_key) DO NOTHING',
        [entry.storageKey, entry.size],
      );
      const result = await client.query(
        `INSERT INTO cache_entries
           (repo_id, tool, scope_ref, artifact_hash, storage_key, size_bytes, duration_ms, tag, git_sha, dirty_hash)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
         ON CONFLICT (repo_id, tool, scope_ref, artifact_hash) DO NOTHING
         RETURNING id`,
        [
          entry.repoId,
          entry.tool,
          entry.scopeRef,
          entry.hash,
          entry.storageKey,
          entry.size,
          entry.durationMs,
          entry.tag,
          entry.gitSha,
          entry.dirtyHash,
        ],
      );
      await client.query('COMMIT');
      return result.rowCount === 1 ? 'created' : 'exists';
    } catch (err) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
  }

  async touchEntry(entry: CacheEntry): Promise<void> {
    await this.pool.query(
      `UPDATE cache_entries SET last_accessed_at = now(), hit_count = hit_count + 1
       WHERE repo_id = $1 AND tool = $2 AND scope_ref = $3 AND artifact_hash = $4`,
      [entry.repoId, entry.tool, entry.scopeRef, entry.hash],
    );
  }

  async recordEvents(events: readonly CacheEventRecord[]): Promise<void> {
    if (events.length === 0) return;
    await this.pool.query(
      `INSERT INTO cache_events (repo_id, tool, artifact_hash, kind, origin, duration_ms, session_id)
       SELECT * FROM unnest($1::bigint[], $2::text[], $3::text[], $4::text[], $5::text[], $6::integer[], $7::text[])`,
      [
        events.map((e) => e.repoId),
        events.map((e) => e.tool),
        events.map((e) => e.hash),
        events.map((e) => e.kind),
        events.map((e) => e.origin),
        events.map((e) => e.durationMs),
        events.map((e) => e.sessionId),
      ],
    );
  }

  async stats(repoId: number): Promise<RepoStats> {
    const { rows } = await this.pool.query(
      `SELECT
         (SELECT count(*) FROM cache_entries WHERE repo_id = $1) AS entries,
         (SELECT coalesce(sum(size_bytes), 0) FROM cache_entries WHERE repo_id = $1) AS stored_bytes,
         count(*) FILTER (WHERE kind = 'hit') AS hits,
         count(*) FILTER (WHERE kind = 'miss') AS misses,
         count(*) FILTER (WHERE kind = 'put') AS uploads,
         coalesce(sum(duration_ms) FILTER (WHERE kind = 'hit'), 0) AS time_saved_ms
       FROM cache_events WHERE repo_id = $1 AND origin = 'server'`,
      [repoId],
    );
    const row = rows[0];
    return {
      entries: Number(row.entries),
      storedBytes: Number(row.stored_bytes),
      hits: Number(row.hits),
      misses: Number(row.misses),
      uploads: Number(row.uploads),
      timeSavedMs: Number(row.time_saved_ms),
    };
  }

  async close(): Promise<void> {
    await this.pool.end();
  }
}

function toEntry(row: Record<string, unknown>): CacheEntry {
  return {
    repoId: Number(row.repo_id),
    tool: row.tool as Tool,
    scopeRef: row.scope_ref as string,
    hash: row.artifact_hash as string,
    storageKey: row.storage_key as string,
    size: Number(row.size_bytes),
    durationMs: row.duration_ms === null ? null : Number(row.duration_ms),
    tag: (row.tag as string | null) ?? null,
    gitSha: (row.git_sha as string | null) ?? null,
    dirtyHash: (row.dirty_hash as string | null) ?? null,
    createdAt: row.created_at as Date,
    lastAccessedAt: row.last_accessed_at as Date,
    hitCount: Number(row.hit_count),
  };
}
