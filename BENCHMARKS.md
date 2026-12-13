# Benchmarks

The question: does monorepo-cache work on real monorepos, on GitHub's runners, and what does it save?

**Short answer.** On typescript-eslint's build, type-check and unit-test tasks (52 Nx tasks), warm runs got through the task step in **12.7 s on average against 119 s** without the cache, 89% less. The whole job, install included, dropped from 139 s to 31 s. On tRPC (31 Turborepo tasks) the task step went from 18 s to 3 s. But tRPC's job is mostly dependency install, which this cache doesn't cover, so the whole job saved about 12 s. All 28 runs passed.

## Method

- **Projects:** public forks of [tRPC](https://github.com/trpc/trpc) (Turborepo `^2.11.10`, pnpm) and [typescript-eslint](https://github.com/typescript-eslint/typescript-eslint) (Nx 23.3.0, pnpm).
- **Workflows:** each fork has a `cache-benchmark.yml` workflow ([tRPC](https://github.com/SonsoriIssah/trpc/blob/main/.github/workflows/cache-benchmark.yml), [typescript-eslint](https://github.com/SonsoriIssah/typescript-eslint/blob/main/.github/workflows/cache-benchmark.yml)) based on [`bench/cache-benchmark.yml`](bench/cache-benchmark.yml). It uses the project's own setup action and commands from the project's own CI. A `tasks` input picks the series:
  - **full:** the tasks from the project's CI that its cache can cover.
    - tRPC: `pnpm build`, then `turbo run typecheck lint` over the packages, then `pnpm typecheck-www`. Upstream type-checks packages with `pnpm run --parallel`, which isn't cached, so this series runs that step through Turborepo instead.
    - typescript-eslint: `nx run-many -t build typecheck test`, without the website and integration-test projects. Upstream runs those separately.
  - **build:** the build command only. tRPC: `pnpm build`, 7 tasks. typescript-eslint: `nx run-many -t build`, 16 tasks.
- **Runners:** GitHub-hosted `ubuntu-latest`, standard runners.
- **Server:** monorepo-cache on a 2-core GitHub Codespace in East US. Metadata was in memory, and runners reached the server through the Codespace's public forwarded port. The server was restarted between the two series, so each cold run started with an empty index.
- **Runs, per project and series:**
  1. three baseline runs without the cache;
  2. one cold run, with the cache empty;
  3. three warm runs, one after another.

  Each run used a fresh runner, so every run started with an empty local cache and every hit came from the remote cache. Nx Cloud was disabled in every run (`NX_NO_CLOUD=true`).
- **Timings** are the GitHub Actions step times, which are whole seconds. "Tasks" is the step that runs the build or task commands. "Job" is the whole job, including dependency install.

## Full series: build, type-check, lint and tests

Fork commits: tRPC [`41cad87`](https://github.com/SonsoriIssah/trpc/commit/41cad87), typescript-eslint [`a2833f9`](https://github.com/SonsoriIssah/typescript-eslint/commit/a2833f9).

### typescript-eslint (Nx, 52 tasks)

| Run | Remote hits | Tasks | Install | Whole job |
| --- | --- | --- | --- | --- |
| Baseline (mean of 3) | none | 119.3 s | 11.3 s | 138.7 s |
| Cold | 0/52 | 126 s | 13 s | 147 s |
| Warm (mean of 3) | 42, 45 and 48 of 52 | **12.7 s** | 10.3 s | **30.7 s** |

#### Why some tasks still ran on warm runs

On the first warm run, 10 of the 52 tasks ran instead of coming from the cache:

- **`types:copy-ast-spec`** is marked `cache: false` in the project's own config, so it runs every time.
- **Nine package builds** had task hashes that the cold run never produced, so the server had nothing stored under them.

In this series these builds hash files that other tasks in the same run have just generated. A likely cause, not yet confirmed, is that their hashes change with the order Nx happens to run tasks in. Each warm run stored its new hashes, so later runs found more of them: 42, then 45, then 48 hits. In the build-only series, where nothing else runs alongside the builds, the same builds were remote hits every time.

### tRPC (Turborepo, 31 tasks)

| Run | Remote hits | Tasks | Install | Whole job |
| --- | --- | --- | --- | --- |
| Baseline (mean of 3) | none | 18.0 s | 41.7 s | 64.0 s |
| Cold | 0/31 | 17 s | 40 s | 68 s |
| Warm (mean of 3) | 31/31 (100%) | **3.0 s** | 39.7 s | 52.3 s |

The 31 tasks come from three Turborepo commands with 7, 18 and 6 tasks. In baseline and cold runs Turborepo reports some tasks as cached; those are the same job's local cache reusing the builds from its first command, not remote hits.

### Every run

| Project | Run | GitHub Actions run | Tasks | Job |
| --- | --- | --- | --- | --- |
| typescript-eslint | baseline 1 | [49162221743](https://github.com/SonsoriIssah/typescript-eslint/actions/runs/49162221743) | 127 s | 143 s |
| typescript-eslint | baseline 2 | [49162246370](https://github.com/SonsoriIssah/typescript-eslint/actions/runs/49162246370) | 104 s | 127 s |
| typescript-eslint | baseline 3 | [49162260862](https://github.com/SonsoriIssah/typescript-eslint/actions/runs/49162260862) | 127 s | 146 s |
| typescript-eslint | cold | [49162271124](https://github.com/SonsoriIssah/typescript-eslint/actions/runs/49162271124) | 126 s | 147 s |
| typescript-eslint | warm 1 | [49162559776](https://github.com/SonsoriIssah/typescript-eslint/actions/runs/49162559776) | 13 s | 30 s |
| typescript-eslint | warm 2 | [49162647062](https://github.com/SonsoriIssah/typescript-eslint/actions/runs/49162647062) | 9 s | 23 s |
| typescript-eslint | warm 3 | [49162731137](https://github.com/SonsoriIssah/typescript-eslint/actions/runs/49162731137) | 16 s | 39 s |
| tRPC | baseline 1 | [49162220577](https://github.com/SonsoriIssah/trpc/actions/runs/49162220577) | 16 s | 64 s |
| tRPC | baseline 2 | [49162246394](https://github.com/SonsoriIssah/trpc/actions/runs/49162246394) | 20 s | 66 s |
| tRPC | baseline 3 | [49162261008](https://github.com/SonsoriIssah/trpc/actions/runs/49162261008) | 18 s | 62 s |
| tRPC | cold | [49162271203](https://github.com/SonsoriIssah/trpc/actions/runs/49162271203) | 17 s | 68 s |
| tRPC | warm 1 | [49162468825](https://github.com/SonsoriIssah/trpc/actions/runs/49162468825) | 4 s | 55 s |
| tRPC | warm 2 | [49162609776](https://github.com/SonsoriIssah/trpc/actions/runs/49162609776) | 1 s | 45 s |
| tRPC | warm 3 | [49162781718](https://github.com/SonsoriIssah/trpc/actions/runs/49162781718) | 4 s | 57 s |

## Build-only series

Fork commits: tRPC [`0573f74`](https://github.com/SonsoriIssah/trpc/commit/0573f74), typescript-eslint [`68f226d`](https://github.com/SonsoriIssah/typescript-eslint/commit/68f226d).

### typescript-eslint (Nx, 16 tasks)

| Run | Remote hits | Tasks | Install | Whole job |
| --- | --- | --- | --- | --- |
| Baseline (mean of 3) | none | 8.3 s | 13.0 s | 29.3 s |
| Cold | 0/16 | 16 s | 10 s | 35 s |
| Warm (mean of 3) | 15/16 (94%) | **5.0 s** | 10.7 s | **22.0 s** |

### tRPC (Turborepo, 7 tasks)

| Run | Remote hits | Tasks | Install | Whole job |
| --- | --- | --- | --- | --- |
| Baseline (mean of 3) | none | 4.0 s | 38.7 s | 49.0 s |
| Cold | 0/7 | 4 s | 35 s | 43 s |
| Warm (mean of 3) | 7/7 (100%) | **1.3 s** | 44.3 s | 54.0 s |

### Every run

| Project | Run | GitHub Actions run | Tasks | Job |
| --- | --- | --- | --- | --- |
| typescript-eslint | baseline 1 | [49160503971](https://github.com/SonsoriIssah/typescript-eslint/actions/runs/49160503971) | 9 s | 31 s |
| typescript-eslint | baseline 2 | [49160517640](https://github.com/SonsoriIssah/typescript-eslint/actions/runs/49160517640) | 7 s | 32 s |
| typescript-eslint | baseline 3 | [49160543300](https://github.com/SonsoriIssah/typescript-eslint/actions/runs/49160543300) | 9 s | 25 s |
| typescript-eslint | cold | [49160554625](https://github.com/SonsoriIssah/typescript-eslint/actions/runs/49160554625) | 16 s | 35 s |
| typescript-eslint | warm 1 | [49160671709](https://github.com/SonsoriIssah/typescript-eslint/actions/runs/49160671709) | 6 s | 24 s |
| typescript-eslint | warm 2 | [49160761714](https://github.com/SonsoriIssah/typescript-eslint/actions/runs/49160761714) | 5 s | 20 s |
| typescript-eslint | warm 3 | [49160842304](https://github.com/SonsoriIssah/typescript-eslint/actions/runs/49160842304) | 4 s | 22 s |
| tRPC | baseline 1 | [49160503803](https://github.com/SonsoriIssah/trpc/actions/runs/49160503803) | 3 s | 42 s |
| tRPC | baseline 2 | [49160521035](https://github.com/SonsoriIssah/trpc/actions/runs/49160521035) | 5 s | 54 s |
| tRPC | baseline 3 | [49160547074](https://github.com/SonsoriIssah/trpc/actions/runs/49160547074) | 4 s | 51 s |
| tRPC | cold | [49160557772](https://github.com/SonsoriIssah/trpc/actions/runs/49160557772) | 4 s | 43 s |
| tRPC | warm 1 | [49160671871](https://github.com/SonsoriIssah/trpc/actions/runs/49160671871) | 1 s | 61 s |
| tRPC | warm 2 | [49160822778](https://github.com/SonsoriIssah/trpc/actions/runs/49160822778) | 2 s | 49 s |
| tRPC | warm 3 | [49160930167](https://github.com/SonsoriIssah/trpc/actions/runs/49160930167) | 1 s | 52 s |

## What this shows

- **It works with real projects and real CI.** All 28 runs passed. Each run with the cache logged in with GitHub OIDC, with no stored secrets, and got a token scoped to `refs/heads/main`. Across both series the server returned no 5xx responses and logged no errors.
- **The saving grows with the work skipped.** Builds of a few seconds save a few seconds. typescript-eslint's type-checks and unit tests take about two minutes without the cache and 13 s with it.
- **The cold run costs little extra:** typescript-eslint's full cold run took 126 s against 119 s without the cache, while uploading every result.
- **Install time is outside this cache's reach.** tRPC spends about 40 s of a 64 s job installing dependencies, and that varies between runs by more than its task step can save.
- **The server location matters.** The same setup with the server on a laptop behind a home connection made tRPC's warm build slower than building, and one Nx run failed when the tunnel dropped mid-download. See [LAPTOP_TUNNEL.md](docs/LAPTOP_TUNNEL.md#what-this-setup-can-and-cant-show).

## Next

- **Confirm why** nine typescript-eslint builds get new hashes in the full series, using `nx show project` and Nx's hash details, and report it upstream if it is a task-graph issue.
- **Repeat on larger runners**, and on CI providers that run their own runners, where the server can sit in the same network as the runners.
