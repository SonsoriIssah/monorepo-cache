# Running the cache from a laptop

This setup costs nothing. The cache server runs on your own computer, and a Cloudflare Quick Tunnel gives it a public HTTPS address that GitHub's runners can reach. GitHub's standard runners are free in public repositories, so the benchmark runs are free too.

It is for demos and for checking that everything works with real GitHub logins and real builds. It is not for speed benchmarks: see [what this setup can and can't show](#what-this-setup-can-and-cant-show). Cloudflare describes Quick Tunnels as being for testing and development only.

## One-time setup

1. Install Cloudflare's tunnel client (this asks you to accept its licence):

   ```powershell
   winget install --id Cloudflare.cloudflared
   ```

   Open a new terminal afterwards so `cloudflared` is on the PATH.

   Or download `cloudflared-windows-amd64.exe` from [Cloudflare's releases page](https://github.com/cloudflare/cloudflared/releases/latest) and save it as `tools\cloudflared.exe` in this project. Don't double-click it: it is a command-line program, and the script starts it for you.

2. Sign in to the GitHub CLI if you haven't already: `gh auth login`.

3. Optional, but it makes the cache survive restarts: put a Postgres connection string in a `.env` file at the project root. The file is git-ignored:

   ```
   DATABASE_URL=postgres://postgres:<your password>@localhost:5432/monorepo_cache
   ```

   Create that database first with `createdb -U postgres monorepo_cache`. Without this file, the index of cached artifacts lives in memory and is lost when the server stops.

## Each session

```powershell
./scripts/start-tunnel.ps1 -Repo <you>/<turbo-fork>, <you>/<nx-fork>
```

The script:

- builds the server;
- opens a tunnel and prints its `https://<random>.trycloudflare.com` address;
- stores that address in each fork's `MONOREPO_CACHE_URL` Actions variable;
- runs the server.

Only repositories owned by your GitHub account can get a cache token. The server itself listens on `127.0.0.1`, so the only way in from outside is through the tunnel, and every cache route needs a token.

Keep the window open and the computer awake. Press Ctrl+C to stop both the server and the tunnel.

The address changes every time the script starts, so start it with `-Repo` each time.

## Benchmark workflow

Copy [`bench/cache-benchmark.yml`](../bench/cache-benchmark.yml) into each fork's `.github/workflows/` folder. Then edit the Node version, install command and build command to match that repository.

The workflow needs the `monorepo-cache` repository to be on GitHub, because it uses the action from `SonsoriIssah/monorepo-cache/action@main`.

A run sequence that gives clean numbers:

1. Three runs with `remote-cache=false`. This is the baseline.
2. One run with `remote-cache=true`. The cache is cold, so this run uploads.
3. Three runs with `remote-cache=true`. These are warm and should be mostly remote hits.

Each warm run ends by printing `/api/stats` for that repository: hits, misses, uploads and build time saved. Run times come from `gh run list --workflow cache-benchmark.yml --repo <you>/<fork>`.

## What this setup can and can't show

Tested in December 2026 with forks of tRPC (Turborepo) and typescript-eslint (Nx), on GitHub's standard runners, with the server on a laptop on a home connection:

- **It works end to end.** GitHub issued real OIDC tokens, the server exchanged them for branch-scoped cache tokens, cold runs uploaded every task, and warm runs restored them: 7 of 7 tasks for tRPC, 13 of 14 for typescript-eslint.
- **It is too slow for speed numbers.** Every download crosses the home connection. The warm tRPC build restored all 7 tasks but took 27 s, against 10 s to build them, at about 3–4 s per download. The "time saved" in `/api/stats` is the build time the tasks originally took; it doesn't subtract download time. For speed benchmarks, run the server in a data centre near the runners.
- **A tunnel that drops mid-download fails an Nx run.** The typescript-eslint warm run failed after every task had succeeded. Its largest download was still streaming 26 s in when the tunnel's connection to Cloudflare closed. Nx stops the run on a cut-off response body ("Failed to read remote cache response body") instead of rebuilding. A server that is down or returns an error status doesn't do this; a connection that breaks part-way through a download does.
- **If the laptop is off when a job starts, the build still passes.** The action warns and the job runs without the cache. The test suite checks this.
- **Quick Tunnels allow up to 200 requests in flight at once.** That is plenty here: Nx fetches at most 16 artifacts in parallel.
- **The tunnel runs over HTTP/2 (TCP), not cloudflared's default, QUIC (UDP).** On the home connection this was tested on, the QUIC link timed out and reconnected every 1–2 minutes. A Quick Tunnel has a single connection, so each reconnect lost the requests in flight: one Nx download in a 2-task build. Over HTTP/2, 5 rounds of warm builds across 5 minutes gave 20 of 20 remote hits and no reconnects. Pass `-Protocol quic` to compare on your own network.
