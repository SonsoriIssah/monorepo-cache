# Running the cache in a GitHub Codespace

A Codespace runs in GitHub's cloud, close to GitHub's runners. It is included in a personal account's free monthly Codespaces allowance: 120 core-hours, or 60 hours on a 2-core machine. That makes it a free place to measure real cache speed. A [laptop behind a tunnel](LAPTOP_TUNNEL.md) is too slow for that.

The repository's [dev container](../.devcontainer/devcontainer.json) sets up three things:
- Node 24;
- the server built on creation;
- port 8080 listed for forwarding.

## Steps

From your own computer, with the GitHub CLI:

```bash
# Once: let gh manage Codespaces (approve it in the browser)
gh auth refresh -h github.com -s codespace

# Create a 2-core Codespace that stops after 2 idle hours
gh codespace create -R <you>/monorepo-cache -b main -m basicLinux32gb --idle-timeout 2h

# Start the server inside it, then make its port public so runners can reach it
gh codespace ssh -c <name> -- bash scripts/start-codespace.sh
gh codespace ports visibility 8080:public -c <name>
```

The server address is `https://<name>-8080.app.github.dev`. Put it in each benchmark repository's `MONOREPO_CACHE_URL` variable:

```bash
gh variable set MONOREPO_CACHE_URL --repo <you>/<fork> --body https://<name>-8080.app.github.dev
```

## Things to know

- **A public port needs no GitHub login, but every cache route still needs a cache token.** Only repositories owned by your account can get one through OIDC. The start script allows the Codespace owner's account by default; set `ALLOWED_OWNER_IDS` to change that.
- **The port goes back to private when the Codespace restarts.** Run the `ports visibility` command again after a restart.
- **A Codespace stops after the idle timeout and is deleted after its retention period.** When the benchmarks are done, stop it to save your allowance, or delete it:

  ```bash
  gh codespace stop -c <name>
  gh codespace delete -c <name>
  ```

- **Metadata is in memory unless `DATABASE_URL` is set.** A Codespace that stops loses the index, so run each benchmark series in one session.
