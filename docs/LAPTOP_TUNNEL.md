# Running the cache from a laptop

This setup costs nothing. The cache server runs on your own computer, and a Cloudflare Quick Tunnel gives it a public HTTPS address that GitHub's runners can reach. GitHub's standard runners are free in public repositories, so the benchmark runs are free too.

It is meant for benchmarks and demos. Cloudflare describes Quick Tunnels as being for testing and development only.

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

## What the numbers mean in this setup

- **Hit rate and build time saved are real.** They depend only on the builds, not on where the server runs.
- **Download and upload speeds are not representative.** Artifacts travel over your home connection, so warm runs will be slower than they would be with a server in a data centre. Quote minutes saved and hit rate, not latency, and say that the server ran on a laptop.
- **If the laptop is off or offline, builds still pass.** The action warns and the job continues without the cache. The test suite checks this.
- **Quick Tunnels allow up to 200 requests in flight at once.** That is plenty here: Nx fetches at most 16 artifacts in parallel.
- **The tunnel runs over HTTP/2 (TCP), not cloudflared's default, QUIC (UDP).** On the home connection this was tested on, the QUIC link timed out and reconnected every 1–2 minutes. A Quick Tunnel has a single connection, so each reconnect lost the requests in flight: one Nx download in a 2-task build. Over HTTP/2, 5 rounds of warm builds across 5 minutes gave 20 of 20 remote hits and no reconnects. Pass `-Protocol quic` to compare on your own network.
