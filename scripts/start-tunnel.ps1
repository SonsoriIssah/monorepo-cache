<#
.SYNOPSIS
  Runs monorepo-cache on this computer and makes it reachable from GitHub Actions
  through a Cloudflare Quick Tunnel. For benchmarks and demos, not production.

.DESCRIPTION
  - Builds the server, then starts `cloudflared tunnel --url` and reads the public
    https://<random>.trycloudflare.com address it is given.
  - Starts the server with:
      * GitHub OIDC enabled for your GitHub account only (the account `gh` is signed in to),
      * a fixed OIDC audience, so workflows keep working when the tunnel address changes,
      * a token secret kept in .data/token-secret, so issued tokens survive restarts.
  - With -Repo, stores the address in each repository's MONOREPO_CACHE_URL Actions
    variable, so workflows pick up the new address without edits.
  - Reads extra settings (for example DATABASE_URL) from a .env file if one exists.

  Press Ctrl+C to stop both the server and the tunnel.

.EXAMPLE
  ./scripts/start-tunnel.ps1
.EXAMPLE
  ./scripts/start-tunnel.ps1 -Repo you/turbo-fork, you/nx-fork
#>
param(
  [int]$Port = 8080,
  [string[]]$Repo = @(),
  [string]$Audience = 'monorepo-cache',
  # HTTP/2 runs over TCP. cloudflared's default, QUIC, runs over UDP, which home and mobile
  # networks often drop after a minute or two; a Quick Tunnel has one connection, so each
  # drop loses the requests in flight.
  [ValidateSet('http2', 'quic', 'auto')]
  [string]$Protocol = 'http2'
)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
Set-Location $root

# cloudflared on the PATH (winget install), or the downloaded .exe copied to tools\cloudflared.exe.
$cloudflared = (Get-Command cloudflared -ErrorAction SilentlyContinue).Source
if (-not $cloudflared -and (Test-Path (Join-Path $root 'tools\cloudflared.exe'))) {
  $cloudflared = Join-Path $root 'tools\cloudflared.exe'
}
if (-not $cloudflared) {
  throw 'cloudflared not found. Run: winget install --id Cloudflare.cloudflared, or save the downloaded cloudflared-windows-amd64.exe as tools\cloudflared.exe'
}
if (-not (Get-Command gh -ErrorAction SilentlyContinue)) {
  throw 'The GitHub CLI (gh) is needed to look up your GitHub account id.'
}

Write-Host 'Building the server...'
npm run build --silent
if ($LASTEXITCODE -ne 0) { throw 'Build failed.' }

$dataDir = Join-Path $root '.data'
New-Item -ItemType Directory -Force -Path $dataDir | Out-Null

# A stable secret: tokens issued before a restart stay valid after it.
$secretFile = Join-Path $dataDir 'token-secret'
if (-not (Test-Path $secretFile)) {
  $bytes = New-Object byte[] 48
  [System.Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($bytes)
  [Convert]::ToBase64String($bytes) | Set-Content -Path $secretFile -NoNewline -Encoding ascii
}
$secret = (Get-Content -Path $secretFile -Raw).Trim()

$ownerId = $env:ALLOWED_OWNER_IDS
if (-not $ownerId) {
  $ownerId = (gh api user --jq .id).Trim()
  if (-not ($ownerId -match '^\d+$')) { throw 'Could not read your GitHub account id. Run: gh auth login' }
}

$tunnelLog = Join-Path $dataDir 'cloudflared.log'
Remove-Item -Path $tunnelLog -ErrorAction SilentlyContinue
Write-Host 'Starting the Cloudflare Quick Tunnel...'
$tunnel = Start-Process -FilePath $cloudflared `
  -ArgumentList @('tunnel', '--no-autoupdate', '--protocol', $Protocol, '--url', "http://127.0.0.1:$Port") `
  -RedirectStandardError $tunnelLog -PassThru -NoNewWindow

try {
  $url = $null
  for ($i = 0; $i -lt 60 -and -not $url; $i++) {
    Start-Sleep -Seconds 1
    if ($tunnel.HasExited) { throw "cloudflared exited early. See $tunnelLog" }
    if (Test-Path $tunnelLog) {
      $match = Select-String -Path $tunnelLog -Pattern 'https://[a-z0-9-]+\.trycloudflare\.com' | Select-Object -First 1
      if ($match) { $url = $match.Matches[0].Value }
    }
  }
  if (-not $url) { throw "No tunnel address after 60 seconds. See $tunnelLog" }

  foreach ($r in $Repo) {
    gh variable set MONOREPO_CACHE_URL --repo $r --body $url
    if ($LASTEXITCODE -ne 0) { throw "Could not set MONOREPO_CACHE_URL on $r" }
    Write-Host "Set MONOREPO_CACHE_URL on $r"
  }

  Write-Host ''
  Write-Host "  Cache server:  $url"
  Write-Host "  OIDC audience: $Audience"
  Write-Host "  Allowed owner: $ownerId (only your repositories can get a token)"
  Write-Host ''
  Write-Host '  In a workflow job:'
  Write-Host '    permissions: { contents: read, id-token: write }'
  Write-Host '    - uses: <you>/monorepo-cache/action@main'
  Write-Host '      with:'
  Write-Host '        server-url: ${{ vars.MONOREPO_CACHE_URL }}'
  Write-Host "        audience: $Audience"
  Write-Host ''
  Write-Host 'The address changes every time this script starts. Keep this window open and the computer awake.'
  Write-Host ''

  $env:PORT = "$Port"
  $env:HOST = '127.0.0.1'
  $env:PUBLIC_URL = $url
  $env:DATA_DIR = $dataDir
  $env:TOKEN_SECRET = $secret
  $env:ALLOWED_OWNER_IDS = $ownerId
  $env:OIDC_AUDIENCE = $Audience
  node --env-file-if-exists=.env dist/main.js
}
finally {
  if (-not $tunnel.HasExited) { Stop-Process -Id $tunnel.Id -Force -ErrorAction SilentlyContinue }
}
