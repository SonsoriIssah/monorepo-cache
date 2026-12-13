# monorepo-cache

A self-hosted remote cache for **Turborepo** and **Nx**.

- **GitHub Actions log in with OIDC,** so no secrets are stored.
- **Writes are scoped to each branch,** so a pull request can't poison the cache your main branch uses.
- **A cache problem never breaks a build.**

Unofficial: not affiliated with Vercel (Turborepo), Nx, Cloudflare or Jog.

## Why

Turborepo and Nx skip tasks whose inputs haven't changed, but CI machines start empty. Without a shared remote cache, every job rebuilds everything.

Hosted caches tie you to one vendor. Some CI runner providers have no Turborepo or Nx cache at all: [Jog's migration guide](https://usejog.com/docs/blacksmith/) says so for Jog. This server works with any runner.

## What it does

- **Speaks both protocols.**
  - Turborepo's [Remote Cache API](https://turborepo.dev/api/remote-cache-spec) is served at `/v8/artifacts/...` and at the spec's own paths.
  - Nx's [self-hosted cache API](https://nx.dev/docs/kb/self-hosted-caching) is served at `/v1/cache/...`.
  - Both are tested against the real `turbo` 2.11 and `nx` 24.1 CLIs.
- **No stored secrets.** The [GitHub Action](action/action.yml) swaps the job's GitHub OIDC token for a short-lived cache token. That token is scoped to the job's repository and branch. You can limit which GitHub accounts may log in.
- **Protects against cache poisoning.** A job writes only to its own branch's scope. It reads, in order:
  1. its own branch;
  2. the pull request's base branch;
  3. the default branch.

  This follows GitHub's own Actions cache rules. `pull_request_target` and `workflow_run` jobs get read-only tokens. So a pull request can never replace an artifact that `main` downloads.
- **Doesn't break builds over errors it controls.** Every status code is one that the CLI in question treats as "carry on without the cache". For Nx this matters most: a 401 or an unexpected 4xx stops the whole run. The Action warns and continues when the server is down, unless you set `fail-on-error`. One case is outside the server's control: if the connection drops in the middle of a download, Nx stops the run ([seen in testing](docs/LAPTOP_TUNNEL.md#what-this-setup-can-and-cant-show)), so run the server somewhere with a reliable connection.
- **Never serves a partial upload.** Uploads stream to a temporary file. They are checked against `Content-Length`, or against chunked framing when a proxy re-chunks them, synced to disk, and only then published. Tests over real sockets cover this.
- **Content-addressed storage.** Identical artifacts are stored once, however many branches use them.
- **Shows what it saved.** `GET /api/stats` reports hits, misses, uploads, hit rate and build time saved for the token's repository.

## Quick start

```bash
npm ci
npm run build
STATIC_TOKENS='[{"token":"dev-token-change-me-0123","repoId":1,"ownerId":1,"repo":"me/my-repo","ref":"refs/heads/main"}]' \
  node dist/main.js
```

Point the CLIs at it:

```bash
# Turborepo
export TURBO_API=http://localhost:8080 TURBO_TOKEN=dev-token-change-me-0123 TURBO_TEAM=me
# Nx
export NX_SELF_HOSTED_REMOTE_CACHE_SERVER=http://localhost:8080 NX_SELF_HOSTED_REMOTE_CACHE_ACCESS_TOKEN=dev-token-change-me-0123
```

To try it from GitHub Actions without renting a server, run it in a free [GitHub Codespace](docs/CODESPACE.md), close to GitHub's runners. Or, for a quick functional check, run it [on your laptop behind a tunnel](docs/LAPTOP_TUNNEL.md).

## In GitHub Actions

Start the server with `ALLOWED_OWNER_IDS` set to your GitHub account or organisation id. Then add the Action to a job:

```yaml
jobs:
  build:
    runs-on: ubuntu-latest
    permissions:
      contents: read
      id-token: write
    steps:
      - uses: actions/checkout@v7
      - uses: SonsoriIssah/monorepo-cache/action@main
        with:
          server-url: https://cache.example.com
      - run: npx turbo run build   # or: npx nx run-many -t build
```

The Action exports `TURBO_API`, `TURBO_TOKEN`, `TURBO_TEAM`, `NX_SELF_HOSTED_REMOTE_CACHE_SERVER` and `NX_SELF_HOSTED_REMOTE_CACHE_ACCESS_TOKEN` for the steps after it, and masks the token in logs.

## Configuration

| Variable | Default | Meaning |
| --- | --- | --- |
| `PORT`, `HOST` | `8080`, `0.0.0.0` | Where the server listens |
| `PUBLIC_URL` | `http://localhost:PORT` | The URL clients use |
| `DATA_DIR` | `.data` | Artifact storage |
| `DATABASE_URL` | unset | Postgres connection string. Unset keeps metadata in memory, which is lost on restart. |
| `TOKEN_SECRET` | random | At least 32 characters. Set it, or issued tokens stop working on restart. |
| `TOKEN_TTL_SECONDS` | `21600` | Lifetime of cache tokens issued for OIDC |
| `ALLOWED_OWNER_IDS` | unset | Comma-separated GitHub account or organisation ids allowed to log in with OIDC. `*` allows anyone. Unset turns OIDC off. |
| `OIDC_AUDIENCE` | `PUBLIC_URL` | The audience the Action must request |
| `DEFAULT_BRANCH` | `main` | Branch every job may read from |
| `DEFAULT_BRANCH_OVERRIDES` | unset | `owner/repo=branch,...` for repositories with another default branch |
| `STATIC_TOKENS` | unset | JSON list of fixed tokens, for local use and non-GitHub CI |
| `MAX_ARTIFACT_BYTES` | 2 GiB | Larger uploads are refused (Nx is told to skip them) |
| `LOG_LEVEL` | `info` | Fastify log level |

## Tests

```bash
npm test            # unit and HTTP tests; set DATABASE_URL to include the Postgres store
npm run test:e2e    # real turbo and nx CLIs against a live server
```

## Status

A working first version. Planned next:

- eviction with a storage quota, and garbage collection of unreferenced blobs;
- Prometheus metrics;
- a Docker image.

Measured on typescript-eslint's build, type-check and unit-test tasks, warm CI runs took 13 s instead of 2 minutes; method and every run are in [BENCHMARKS.md](BENCHMARKS.md). Design notes are in [docs/DESIGN.md](docs/DESIGN.md).

## Licence

[MIT](LICENSE)
