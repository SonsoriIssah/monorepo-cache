#!/usr/bin/env bash
# Starts monorepo-cache in the background inside a GitHub Codespace, on port 8080.
#
# A Codespace runs in GitHub's cloud, close to GitHub's runners, and is included in
# a personal account's free monthly Codespaces allowance. After this script, make
# the port public from your own computer, so runners can reach it:
#
#   gh codespace ports visibility 8080:public -c <codespace name>
#
# Every cache route still needs a token; only repositories owned by ALLOWED_OWNER_IDS
# (default: the Codespace owner's GitHub account) can get one through GitHub OIDC.
set -euo pipefail
cd "$(dirname "$0")/.."

# `gh codespace ssh` sessions don't get the Codespace's variables. Read just the ones
# needed from its env file, which also holds tokens that the server must not inherit.
codespace_env=/workspaces/.codespaces/shared/.env
if [ -z "${CODESPACE_NAME:-}" ] && [ -f "$codespace_env" ]; then
  for name in CODESPACE_NAME GITHUB_CODESPACES_PORT_FORWARDING_DOMAIN GITHUB_USER; do
    value=$(sed -n "s/^${name}=//p" "$codespace_env" | head -1)
    if [ -n "$value" ]; then printf -v "$name" '%s' "$value"; fi
  done
fi

if [ -z "${CODESPACE_NAME:-}" ]; then
  echo "Run this inside a GitHub Codespace." >&2
  exit 1
fi

port="${PORT:-8080}"
url="https://${CODESPACE_NAME}-${port}.${GITHUB_CODESPACES_PORT_FORWARDING_DOMAIN:-app.github.dev}"
mkdir -p .data

# A stable secret, so tokens stay valid if the server restarts.
if [ ! -s .data/token-secret ]; then
  head -c 48 /dev/urandom | base64 | tr -d '\n' > .data/token-secret
fi

owner_ids="${ALLOWED_OWNER_IDS:-}"
if [ -z "$owner_ids" ] && [ -n "${GITHUB_USER:-}" ]; then
  owner_ids=$(curl -fsS "https://api.github.com/users/${GITHUB_USER}" | sed -n 's/^ *"id": *\([0-9][0-9]*\),$/\1/p' | head -1)
fi
if [ -z "$owner_ids" ]; then
  echo "Could not work out your GitHub account id. Set ALLOWED_OWNER_IDS." >&2
  exit 1
fi

[ -f dist/main.js ] || { npm ci && npm run build; }

# Replace a server started earlier by this script.
if [ -f .data/server.pid ] && kill -0 "$(cat .data/server.pid)" 2>/dev/null; then
  kill "$(cat .data/server.pid)"
  sleep 1
fi

PORT="$port" HOST=0.0.0.0 PUBLIC_URL="$url" DATA_DIR="$PWD/.data" \
  TOKEN_SECRET="$(cat .data/token-secret)" ALLOWED_OWNER_IDS="$owner_ids" \
  OIDC_AUDIENCE="${OIDC_AUDIENCE:-monorepo-cache}" LOG_LEVEL="${LOG_LEVEL:-info}" \
  setsid nohup node dist/main.js >> .data/server.log 2>&1 < /dev/null &
echo $! > .data/server.pid

for _ in $(seq 1 30); do
  curl -fsS "http://127.0.0.1:${port}/healthz" > /dev/null 2>&1 && break
  sleep 1
done
if ! curl -fsS "http://127.0.0.1:${port}/healthz" > /dev/null 2>&1; then
  echo "The server did not start. Last lines of .data/server.log:" >&2
  tail -20 .data/server.log >&2
  exit 1
fi
echo "monorepo-cache is running at ${url} (allowed owner ids: ${owner_ids})"
