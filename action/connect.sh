#!/usr/bin/env bash
# Swaps this job's GitHub OIDC token for a short-lived, branch-scoped monorepo-cache
# token and exports the Turborepo and Nx settings for later steps.
#
# A cache must never break a build: unless fail-on-error is "true", every failure is
# a warning and the job carries on without the remote cache.
set -uo pipefail

server="${INPUT_SERVER_URL:-}"
server="${server%/}"
audience="${INPUT_AUDIENCE:-}"
audience="${audience:-$server}"
fail_on_error="${INPUT_FAIL_ON_ERROR:-false}"

set_output() {
  if [ -n "${GITHUB_OUTPUT:-}" ]; then echo "$1" >> "$GITHUB_OUTPUT"; fi
}

give_up() {
  set_output "connected=false"
  if [ "$fail_on_error" = "true" ]; then
    echo "::error title=monorepo-cache::$1"
    exit 1
  fi
  echo "::warning title=monorepo-cache::$1 Continuing without the remote cache."
  exit 0
}

json_field() {
  # Tokens are base64url and dots, so a quoted-string match is enough; no jq needed.
  sed -n "s/.*\"$1\"[[:space:]]*:[[:space:]]*\"\([^\"]*\)\".*/\1/p"
}

[ -n "$server" ] || give_up "The server-url input is empty."
[ -n "${GITHUB_ENV:-}" ] || give_up "GITHUB_ENV is not set; this script must run inside GitHub Actions."
if [ -z "${ACTIONS_ID_TOKEN_REQUEST_URL:-}" ] || [ -z "${ACTIONS_ID_TOKEN_REQUEST_TOKEN:-}" ]; then
  give_up "No OIDC token is available to this job. Add 'permissions: id-token: write' to the job (pull requests from forks never get one)."
fi

oidc_response=$(curl -sS --fail --max-time 15 --retry 2 -G \
  -H "Authorization: bearer ${ACTIONS_ID_TOKEN_REQUEST_TOKEN}" \
  --data-urlencode "audience=${audience}" \
  "${ACTIONS_ID_TOKEN_REQUEST_URL}") || give_up "Could not get an OIDC token from GitHub."
oidc_token=$(printf '%s' "$oidc_response" | json_field value)
[ -n "$oidc_token" ] || give_up "GitHub's OIDC response contained no token."
echo "::add-mask::${oidc_token}"

exchange=$(curl -sS --max-time 20 --retry 2 -w '\n%{http_code}' -X POST \
  -H 'content-type: application/json' \
  --data "{\"token\":\"${oidc_token}\"}" \
  "${server}/auth/github-oidc") || give_up "Could not reach ${server}."
status="${exchange##*$'\n'}"
body="${exchange%$'\n'*}"
[ "$status" = "200" ] || give_up "Token exchange with ${server} failed (HTTP ${status}): ${body}"

cache_token=$(printf '%s' "$body" | json_field token)
[ -n "$cache_token" ] || give_up "The server's response contained no token."
echo "::add-mask::${cache_token}"
write_scope=$(printf '%s' "$body" | json_field writeScope)

{
  if [ "${INPUT_TURBO:-true}" = "true" ]; then
    echo "TURBO_API=${server}"
    echo "TURBO_TOKEN=${cache_token}"
    echo "TURBO_TEAM=${INPUT_TURBO_TEAM:-${GITHUB_REPOSITORY_OWNER:-monorepo-cache}}"
  fi
  if [ "${INPUT_NX:-true}" = "true" ]; then
    echo "NX_SELF_HOSTED_REMOTE_CACHE_SERVER=${server}"
    echo "NX_SELF_HOSTED_REMOTE_CACHE_ACCESS_TOKEN=${cache_token}"
  fi
} >> "$GITHUB_ENV"
set_output "connected=true"

if [ -n "$write_scope" ]; then
  echo "monorepo-cache: connected to ${server}; uploads go to ${write_scope}"
else
  echo "monorepo-cache: connected to ${server}; read-only for this event"
fi
