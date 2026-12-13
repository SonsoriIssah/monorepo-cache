# Benchmarks

The question: does monorepo-cache work on real monorepos, on GitHub's runners, and what does it save?

Short answer: it works on real projects, with 94–100% of tasks restored on warm runs and every run green. But on these two projects the build step takes only 3–9 seconds, so the saving is a few seconds a run. Those numbers say little about larger task graphs; see [next](#next).

## Method

- **Projects:** public forks of [tRPC](https://github.com/trpc/trpc) (Turborepo `^2.11.10`, pnpm) and [typescript-eslint](https://github.com/typescript-eslint/typescript-eslint) (Nx 23.3.0, pnpm), at fork commits [`0573f74`](https://github.com/SonsoriIssah/trpc/commit/0573f74) and [`68f226d`](https://github.com/SonsoriIssah/typescript-eslint/commit/68f226d).
- **Workflow:** [`bench/cache-benchmark.yml`](bench/cache-benchmark.yml), adapted for each project. It uses the project's own setup action and its own CI build command:
  - tRPC: `pnpm build`, which runs Turborepo over 7 package tasks;
  - typescript-eslint: `nx run-many -t build`, 16 tasks.
- **Runners:** GitHub-hosted `ubuntu-latest`, standard runners.
- **Server:** monorepo-cache on a 2-core GitHub Codespace in East US. Metadata was in memory, and runners reached the server through the Codespace's public forwarded port.
- **Runs, per project:**
  1. three baseline runs without the cache;
  2. one cold run, with the cache empty;
  3. three warm runs, one after another.

  Each run used a fresh runner, so every run started with an empty local cache and every hit came from the remote cache. Nx Cloud was disabled in every run (`NX_NO_CLOUD=true`).
- **Timings** are the GitHub Actions step times, which are whole seconds. "Build" is the build step only. "Job" is the whole job, including dependency install.

## Results

### typescript-eslint (Nx, 16 tasks)

| Run | Remote hits | Build step | Install | Whole job |
| --- | --- | --- | --- | --- |
| Baseline (mean of 3) | none | 8.3 s | 13.0 s | 29.3 s |
| Cold | 0/16 | 16 s | 10 s | 35 s |
| Warm (mean of 3) | 15/16 (94%) | **5.0 s** | 10.7 s | **22.0 s** |

### tRPC (Turborepo, 7 tasks)

| Run | Remote hits | Build step | Install | Whole job |
| --- | --- | --- | --- | --- |
| Baseline (mean of 3) | none | 4.0 s | 38.7 s | 49.0 s |
| Cold | 0/7 | 4 s | 35 s | 43 s |
| Warm (mean of 3) | 7/7 (100%) | **1.3 s** | 44.3 s | 54.0 s |

### Every run

| Project | Run | GitHub Actions run | Build | Job |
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

- **It works with real projects and real CI.** All 14 runs passed. Each run with the cache logged in with GitHub OIDC, with no stored secrets, and got a token scoped to `refs/heads/main`. The server answered 117 cache requests with no server errors.
- **Warm builds were restored remotely: 15 of 16 tasks for typescript-eslint and 7 of 7 for tRPC.** The build step fell by 40% and 67%. In absolute terms that is 3.3 s and 2.7 s, because these builds are already fast.
- **The cold run costs extra time while it uploads:** typescript-eslint's build step took 16 s against 8.3 s without the cache.
- **Whole-job time is dominated by installing dependencies,** which this cache doesn't touch. tRPC's install time varied between runs (32–51 s) by far more than the build step can save, which is why its warm jobs were not faster overall. typescript-eslint's warm jobs averaged 7 s faster.
- **The server location matters.** The same setup with the server on a laptop behind a home connection made tRPC's warm build slower than building, and one Nx run failed when the tunnel dropped mid-download. See [LAPTOP_TUNNEL.md](docs/LAPTOP_TUNNEL.md#what-this-setup-can-and-cant-show).

## Next

A remote cache pays off when it skips expensive tasks: type-checking, linting and tests across many packages. The next series will cache those targets as well, for example `nx run-many -t build typecheck test` on typescript-eslint, where tests take minutes. That series will also run on a larger runner.
