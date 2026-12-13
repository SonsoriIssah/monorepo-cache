# monorepo-cache: design

An unofficial remote cache for **Turborepo** and **Nx**, built to run beside Jog's GitHub Actions runners. Jog's Blacksmith migration guide notes that Jog has no built-in Turborepo or Nx remote cache. This project is one way to fill that gap.

## Goals

1. **Protocol-correct** for both clients: the Turborepo Remote Cache API (OpenAPI 1.0.0, turborepo.dev) and Nx's custom remote cache spec (nx.dev, "Self-hosted remote cache").
2. **No secrets to configure.** A job exchanges its GitHub Actions OIDC token for a short-lived cache token, so no `TURBO_TOKEN` secret is ever created.
3. **No cache poisoning across branches.** A feature branch can read `main`'s artifacts but can never write into `main`'s namespace.
4. **Never break a build.** A cache that is down, full or slow must degrade to a cache miss. It must not fail the user's CI run.
5. **Measurable.** Every hit, miss and upload is recorded, so hit rate and time saved are numbers, not claims.

Non-goals for the MVP: a dashboard UI, multiple regions, Bazel (Jog already serves a Bazel cache), test selection, billing.

## Protocol surface

### Turborepo
The spec lists paths relative to the server root (`/artifacts/...`). The `turbo` client calls them under `/v8/`, so the server mounts both. The integration test against the real `turbo` CLI is the final arbiter.

| Method | Path | Behaviour |
|---|---|---|
| `GET` | `/v8/artifacts/status` | `{"status":"enabled"}` |
| `HEAD` | `/v8/artifacts/:hash` | 200 with `Content-Length`, `x-artifact-duration`, `x-artifact-sha`, `x-artifact-dirty-hash`; or 404 |
| `GET` | `/v8/artifacts/:hash` | Streams the artifact, adding `x-artifact-tag` to the HEAD headers; or 404 |
| `PUT` | `/v8/artifacts/:hash` | Streams to disk and validates `Content-Length`. Returns 202 `{"urls":[...]}`. If the hash already exists in this scope, the upload is a no-op (first writer wins). |
| `POST` | `/v8/artifacts` | Batch query: `{hashes:[...]}` → `{hash: {size, taskDurationMs, tag} \| null}` |
| `POST` | `/v8/artifacts/events` | Records HIT/MISS events, including `duration` (time saved) |

`teamId` and `slug` are accepted and ignored. The tenant comes from the token, never from a query parameter.

### Nx
| Method | Path | Behaviour |
|---|---|---|
| `GET` | `/v1/cache/:hash` | 200 stream, or 404 (Nx reads 404 as a miss) |
| `PUT` | `/v1/cache/:hash` | 200 when stored; **409** if the hash already exists in this scope; **403** if the token may not write |

Status-code rules from the Nx docs:
- Nx treats **401 as fatal** and stops the run.
- 404 on GET, 403 on PUT and 409 on PUT are normal answers.
- 408, 429 and 5xx are non-fatal: Nx warns and rebuilds locally.

Design consequence: return 401 only for a token that is genuinely missing or invalid. Token lifetime must exceed the longest job (default 6 h, configurable). Overload and disk-full return 503, so builds continue.

## Upload integrity

Both docs warn that a truncated upload must never become readable. The rules:

1. Stream the body into `tmp/<uuid>`, counting bytes and computing SHA-256 on the way.
2. If the stream errors or closes early, **or** the byte count differs from `Content-Length`, delete the temp file and return 400. Nothing is published.
3. `fsync` the file, then `rename` it to `blobs/<aa>/<bb>/<sha256>`. If that blob already exists (same content uploaded elsewhere), drop the temp file. Rename is atomic within one filesystem.
4. Only then insert the metadata row with `INSERT … ON CONFLICT DO NOTHING`. If the row already existed, the upload is a no-op (Turbo) or a 409 (Nx).

A blob written in step 3 whose row insert lost the race is an orphan. Garbage collection deletes blobs that have no entry and are older than a grace period, so an in-flight upload is never collected.

## Identity, tokens and scoping

```
job ──(GitHub OIDC JWT, aud = server URL)──▶ POST /auth/github-oidc
server: verify signature (GitHub JWKS, cached) + iss + aud + exp
        owner allowlist (repository_owner_id)  ← stops random repos using the cache
        compute scopes from (ref, event_name, base_ref, default branch)
     ◀── cache token (HS256 JWT, default TTL 6 h)
job exports TURBO_API / TURBO_TOKEN / TURBO_TEAM /
            NX_SELF_HOSTED_REMOTE_CACHE_SERVER / NX_SELF_HOSTED_REMOTE_CACHE_ACCESS_TOKEN
```

**Scopes** mirror GitHub Actions' own cache isolation rules:

| Job | Writes to | Reads from (in order) |
|---|---|---|
| push to `main` (default branch) | `refs/heads/main` | `refs/heads/main` |
| push to `feat/x` | `refs/heads/feat/x` | `feat/x`, then `main` |
| pull_request #12 into `main` | `refs/pull/12/merge` | `refs/pull/12/merge`, then `refs/heads/main` (base), then default |
| tag `v1.2.0` | `refs/tags/v1.2.0` | the tag, then default |

So a PR can never write an artifact that `main` will later read. A read returns the first scope that has the hash.

**Default branch.** GitHub's OIDC token doesn't carry the default branch, and a value supplied by the job can't be trusted: a PR could claim to be `main`. The server takes it from configuration (`DEFAULT_BRANCH`, default `main`, with per-repository overrides). A GitHub App lookup can replace this later.

**Static tokens.** For local development and benchmarks, `STATIC_TOKENS` maps a fixed token to a repository and scope. They are off unless configured.

## Data model (Postgres)

```sql
repos(id bigserial PK, github_repo_id bigint UNIQUE, github_owner_id bigint, full_name text, created_at)
blobs(storage_key text PK /*sha256 hex*/, size_bytes bigint, created_at)
cache_entries(id bigserial PK, repo_id, tool /*turbo|nx*/, scope_ref text, artifact_hash text,
              storage_key → blobs, size_bytes, duration_ms, tag, git_sha, dirty_hash,
              created_at, last_accessed_at, hit_count,
              UNIQUE(repo_id, tool, scope_ref, artifact_hash))
cache_events(id bigserial PK, repo_id, tool, artifact_hash, kind /*hit|miss|put*/, source /*local|remote*/,
             duration_ms, session_id, created_at)
```

Content addressing means identical artifacts uploaded from different branches are stored once on disk. Tests use an in-memory implementation of the same `MetadataStore` interface, so the HTTP layer runs without a database.

## Eviction (milestone 7)

Each owner gets a byte quota. Once over it, the server deletes entries least-recently-accessed first, then garbage-collects unreferenced blobs past the grace period. On Linux, deleting a blob mid-download is safe, because the open file handle keeps the data until the reader finishes. On Windows the unlink can fail; the collector retries on the next pass.

## Failure behaviour

| Situation | Response | Effect on the build |
|---|---|---|
| Unknown hash | 404 | Miss, so the task runs |
| Truncated upload | 400; nothing stored | Client moves on |
| Disk full / store error | 503 | Nx and Turbo warn and continue |
| Write outside the token's scope | Nx: 403 (upload skipped); Turbo: 403 | Upload skipped |
| Bad or expired token | 401 | Nx stops; hence the long TTL |

## Stack

Node 24 + TypeScript + Fastify 5 (streaming request bodies), `jose` for JWT and JWKS, `pg` for Postgres, Vitest for tests. Integration tests drive the real `turbo` and `nx` CLIs against a live server.
