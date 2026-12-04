<#
.SYNOPSIS
  Deploys the Fund Tracker on this Windows computer and puts it online through a Cloudflare tunnel.

.DESCRIPTION
  Run it from the cloned repository, in Windows PowerShell or PowerShell 7:

      .\scripts\deploy-tunnel.ps1

  Every run: gets the latest code (git pull), installs, updates the database, builds, starts the
  tunnel (or keeps the one already running) and runs the app. The window must stay open; Ctrl+C
  stops the app but not the tunnel, so running the script again keeps the same address.

  The first run asks for the PostgreSQL connection and writes apps/api/.env. Emails are not sent
  until you fill in the SMTP_ settings there (until then they are printed in this window).

  Two kinds of tunnel:
  - Quick tunnel (the default): free, no account. The address (https://....trycloudflare.com) stays
    while the tunnel runs, and changes when the tunnel is closed (-Stop) or the computer restarts.
  - Named tunnel: a fixed address on your own domain. In the Cloudflare dashboard (Zero Trust >
    Networks > Tunnels) create a tunnel, add a public hostname pointing to http://localhost:4200,
    and copy its token. Then run once:
        .\scripts\deploy-tunnel.ps1 -TunnelToken <token> -PublicUrl https://funds.example.org
    Later runs remember both. To go back to a quick tunnel, run with -QuickTunnel.

  Nothing needs to be opened in the firewall or the router: the tunnel connects outwards.

.EXAMPLE
  .\scripts\deploy-tunnel.ps1                 # deploy or update, and run
  When the app is online, the script shows its link, copies it to the clipboard and saves it in
  link.txt in the data folder.

.EXAMPLE
  .\scripts\deploy-tunnel.ps1                 # deploy or update, and run
.EXAMPLE
  .\scripts\deploy-tunnel.ps1 -Link           # show the link again, and whether it works
.EXAMPLE
  .\scripts\deploy-tunnel.ps1 -Stop           # close the tunnel and stop the app
#>
[CmdletBinding()]
param(
  # where the uploads, the tunnel's log and its settings are kept (outside the code, so updates never touch them)
  [string]$DataDir = 'C:\FundTrackerData',
  [int]$Port = 4200,
  # first run only: the PostgreSQL connection, instead of answering the questions
  [string]$DatabaseUrl,
  # a Cloudflare named tunnel: its token and its address
  [string]$TunnelToken,
  [string]$PublicUrl,
  [switch]$QuickTunnel,
  # deploy what is here, without git pull
  [switch]$NoPull,
  # only show the page's link and whether the app and the tunnel are running
  [switch]$Link,
  [switch]$Stop
)

$ErrorActionPreference = 'Stop'
# a failure is shown as its message alone, without PowerShell's script position
trap {
  Write-Host ''
  Write-Host $_.Exception.Message -ForegroundColor Red
  Write-Host ''
  exit 1
}
$App =Split-Path -Parent $PSScriptRoot
$EnvFile = Join-Path $App 'apps\api\.env'
$TunnelLog = Join-Path $DataDir 'tunnel.log'
$TunnelPid = Join-Path $DataDir 'tunnel.pid'
$NamedFile = Join-Path $DataDir 'named-tunnel.json'
$LockHash = Join-Path $DataDir 'installed-packages.sha256'
$LinkFile = Join-Path $DataDir 'link.txt'
$Utf8 = New-Object System.Text.UTF8Encoding $false

function Say([string]$text, [string]$color = 'Cyan') { Write-Host "==> $text" -ForegroundColor $color }

# runs a program and stops the deployment if it fails
function Run([string]$what, [scriptblock]$command) {
  Say $what
  & $command
  if ($LASTEXITCODE -ne 0) { throw "$what failed (exit code $LASTEXITCODE). See the messages above." }
}

function Read-EnvFile {
  if (Test-Path $EnvFile) { return [string[]](Get-Content $EnvFile) }
  return [string[]]@()
}

# sets KEY=value in apps/api/.env (UTF-8 without BOM, or the first line would not be read)
function Set-EnvValue([string]$key, [string]$value) {
  $line = "$key=`"$value`""
  $found = $false
  $lines = foreach ($l in (Read-EnvFile)) {
    if ($l -match "^$key=") { $found = $true; $line } else { $l }
  }
  if (-not $found) { $lines = @($lines) + $line }
  [IO.File]::WriteAllLines($EnvFile, [string[]]$lines, $Utf8)
}

function Get-TunnelProcess {
  if (-not (Test-Path $TunnelPid)) { return $null }
  $p = Get-Process -Id (Get-Content $TunnelPid) -ErrorAction SilentlyContinue
  if ($p -and $p.ProcessName -eq 'cloudflared') { return $p }
  return $null
}

function Get-QuickTunnelUrl {
  if (-not (Test-Path $TunnelLog)) { return $null }
  $m = Select-String -Path $TunnelLog -Pattern 'https://[a-z0-9-]+\.trycloudflare\.com' | Select-Object -First 1
  if ($m) { return $m.Matches[0].Value }
  return $null
}

function Get-AppListener {
  Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1
}

function Find-Cloudflared {
  $cmd = Get-Command cloudflared -ErrorAction SilentlyContinue
  if ($cmd) { return $cmd.Source }
  foreach ($p in @("${env:ProgramFiles(x86)}\cloudflared\cloudflared.exe", "$env:ProgramFiles\cloudflared\cloudflared.exe", "$env:LOCALAPPDATA\Microsoft\WinGet\Links\cloudflared.exe")) {
    if ($p -and (Test-Path $p)) { return $p }
  }
  return $null
}

# the user's eyes only: a file that holds a secret
function Protect-File([string]$path) {
  icacls $path /inheritance:r /grant:r "$($env:USERNAME):(R,W)" | Out-Null
}

# the port the settings already use, unless -Port says otherwise
if (-not $PSBoundParameters.ContainsKey('Port')) {
  $saved = Read-EnvFile | Where-Object { $_ -match '^API_PORT="?(\d+)"?' } | Select-Object -First 1
  if ($saved -and $saved -match '^API_PORT="?(\d+)"?') { $Port = [int]$Matches[1] }
}

function Test-Health([string]$base) {
  try { return (Invoke-RestMethod -Uri "$base/api/health" -TimeoutSec 10).ok -eq $true } catch { return $false }
}

# The public link, looked up through Cloudflare's own name server (1.1.1.1). Asking this network's
# name server about a brand-new address too early makes it remember the address as missing, so
# the link would not open here (or on phones on this Wi-Fi) for a while.
function Test-PublicLink([string]$address) {
  $name = ([uri]$address).Host
  $ip = $null
  try {
    $ip = (Resolve-DnsName -Name $name -Type A -Server 1.1.1.1 -DnsOnly -ErrorAction Stop | Where-Object { $_.IPAddress } | Select-Object -First 1).IPAddress
  } catch { return $false }
  if (-not $ip) { return $false }
  $answer = & curl.exe -s -m 10 --resolve "${name}:443:$ip" "$address/api/health"
  return [bool]($answer -match '"ok":\s*true')
}

# the link in a frame, so it stands out among the messages
function Show-Link([string]$address) {
  $text = "  Open the Fund Tracker:  $address  "
  $line = '+' + ('-' * $text.Length) + '+'
  Write-Host ''
  Write-Host "  $line" -ForegroundColor Green
  Write-Host "  |$text|" -ForegroundColor Green
  Write-Host "  $line" -ForegroundColor Green
  Write-Host ''
}

# ----------------------------- link -----------------------------

if ($Link) {
  if (-not (Test-Path $LinkFile)) { Say 'No link yet: run this script without -Link to deploy first.' 'Yellow'; return }
  $address = (Get-Content $LinkFile -Raw).Trim()
  Show-Link $address
  try { Set-Clipboard -Value $address; Write-Host '  Copied to the clipboard.' } catch { }
  $appUp = Test-Health "http://localhost:$Port"
  $tunnelUp = [bool](Get-TunnelProcess)
  if ($appUp -and $tunnelUp -and (Test-PublicLink $address)) {
    Write-Host '  It works: the app and the tunnel are running.' -ForegroundColor Green
  } else {
    if (-not $appUp) { Write-Host '  The app is not running.' -ForegroundColor Yellow }
    if (-not $tunnelUp) { Write-Host '  The tunnel is not running; a new quick tunnel gets a different link.' -ForegroundColor Yellow }
    if ($appUp -and $tunnelUp) { Write-Host '  The link does not answer yet; try again in a minute.' -ForegroundColor Yellow }
    Write-Host '  Run this script without -Link to start them.'
  }
  Write-Host ''
  return
}

# ----------------------------- stop -----------------------------

if ($Stop) {
  $t = Get-TunnelProcess
  if ($t) { Stop-Process -Id $t.Id; Say 'Tunnel closed.' } else { Say 'The tunnel was not running.' }
  Remove-Item $TunnelPid -ErrorAction SilentlyContinue
  $l = Get-AppListener
  if ($l) {
    $p = Get-Process -Id $l.OwningProcess -ErrorAction SilentlyContinue
    if ($p -and $p.ProcessName -eq 'node') { Stop-Process -Id $p.Id; Say "App stopped (port $Port)." }
    else { Say "Port $Port is used by $($p.ProcessName), not the app; left alone." 'Yellow' }
  }
  return
}

# ----------------------------- checks -----------------------------

if (-not (Test-Path (Join-Path $App 'apps\api\prisma\schema.prisma'))) {
  throw "Run this script from the Fund Tracker repository (scripts\deploy-tunnel.ps1). $App is not one."
}

# a copy used for development keeps its own settings: deploy from a separate copy instead
if ((Test-Path $EnvFile) -and -not ((Read-EnvFile) -match '^NODE_ENV="?production"?')) {
  throw @"
$App is set up for development (apps\api\.env does not say NODE_ENV="production"), so this script leaves it alone.
Deploy from a separate copy, for example:
    git clone https://github.com/gadiana/fundtracker.git C:\FundTracker
    C:\FundTracker\scripts\deploy-tunnel.cmd
"@
}

$node = Get-Command node -ErrorAction SilentlyContinue
if (-not $node) { throw 'Node.js is not installed. Install Node.js 22 LTS or newer from https://nodejs.org and run this again.' }
$version = [version]((node --version).TrimStart('v'))
if ($version -lt [version]'22.12.0') { throw "Node.js $version is too old. Install Node.js 22 LTS or newer from https://nodejs.org." }

$cloudflared = Find-Cloudflared
if (-not $cloudflared) {
  Say 'cloudflared (the Cloudflare tunnel program) is not installed.' 'Yellow'
  $answer = Read-Host 'Install it now with winget? [Y/n]'
  if ($answer -and $answer -notmatch '^[Yy]') { throw 'Install cloudflared (https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/downloads/) and run this again.' }
  winget install --id Cloudflare.cloudflared --exact
  $cloudflared = Find-Cloudflared
  if (-not $cloudflared) { throw 'cloudflared was installed but not found. Open a new PowerShell window and run this again.' }
}

if (Get-AppListener) {
  throw "Something is already running on port $Port, probably the app. Stop it first (Ctrl+C in its window, or run this script with -Stop), then run this again."
}

New-Item -ItemType Directory -Force -Path (Join-Path $DataDir 'storage') | Out-Null

# ----------------------------- tunnel kind -----------------------------

if ($QuickTunnel) { Remove-Item $NamedFile -ErrorAction SilentlyContinue }
if ($TunnelToken -or $PublicUrl) {
  if (-not ($TunnelToken -and $PublicUrl)) { throw 'A named tunnel needs both -TunnelToken and -PublicUrl.' }
  if ($PublicUrl -notmatch '^https://[^/]+$') { throw '-PublicUrl must look like https://funds.example.org (https, no path).' }
  # a different tunnel from the one running: close the old one
  $old = Get-TunnelProcess
  if ($old) { Stop-Process -Id $old.Id; Remove-Item $TunnelPid }
  [IO.File]::WriteAllText($NamedFile, (@{ token = $TunnelToken; url = $PublicUrl } | ConvertTo-Json), $Utf8)
  Protect-File $NamedFile
}
$named = $null
if (Test-Path $NamedFile) { $named = Get-Content $NamedFile -Raw | ConvertFrom-Json }

# ----------------------------- code and settings -----------------------------

Set-Location $App

if (-not $NoPull -and (Test-Path (Join-Path $App '.git'))) {
  # (Windows PowerShell treats a program's error output as a failure while errors stop the script)
  $ErrorActionPreference = 'Continue'
  git rev-parse --abbrev-ref --symbolic-full-name '@{u}' 2>$null | Out-Null
  $tracked = $LASTEXITCODE -eq 0
  $ErrorActionPreference = 'Stop'
  if ($tracked) {
    Run 'Getting the latest code' { git pull --ff-only }
  } else {
    Say "This branch follows no branch on GitHub, so there is nothing to pull; deploying the code as it is." 'Yellow'
  }
}

if (-not (Test-Path $EnvFile)) {
  Say 'First run: the settings (apps\api\.env)'
  if (-not $DatabaseUrl) {
    Write-Host 'The PostgreSQL database (press Enter to accept the value in brackets).'
    $dbHost = Read-Host 'Server [localhost]'; if (-not $dbHost) { $dbHost = 'localhost' }
    $dbPort = Read-Host 'Port [5432]'; if (-not $dbPort) { $dbPort = '5432' }
    $dbUser = Read-Host 'User [postgres]'; if (-not $dbUser) { $dbUser = 'postgres' }
    $secure = Read-Host 'Password' -AsSecureString
    $dbPass = [Runtime.InteropServices.Marshal]::PtrToStringAuto([Runtime.InteropServices.Marshal]::SecureStringToBSTR($secure))
    $dbName = Read-Host 'Database name (created if missing) [fundtracker]'; if (-not $dbName) { $dbName = 'fundtracker' }
    $DatabaseUrl = "postgresql://$([uri]::EscapeDataString($dbUser)):$([uri]::EscapeDataString($dbPass))@${dbHost}:$dbPort/$([uri]::EscapeDataString($dbName))?schema=public"
  }
  $bytes = New-Object byte[] 48
  [Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($bytes)
  $jwt = [Convert]::ToBase64String($bytes).TrimEnd('=').Replace('+', '-').Replace('/', '_')
  $storage = (Join-Path $DataDir 'storage').Replace('\', '/')
  $lines = @(
    '# Written by scripts/deploy-tunnel.ps1. WEB_URL is set on every run to the tunnel''s address.',
    'NODE_ENV="production"',
    "DATABASE_URL=`"$DatabaseUrl`"",
    'WEB_URL="https://localhost"',
    "API_PORT=`"$Port`"",
    'SERVE_WEB="true"',
    'TRUST_PROXY="true"',
    "JWT_SECRET=`"$jwt`"",
    "UPLOAD_DIR=`"$storage`"",
    '',
    '# Email: fill these in to send verification, password reset and receipt emails.',
    'SMTP_HOST=""',
    'SMTP_PORT="587"',
    'SMTP_SECURE="false"',
    'SMTP_USER=""',
    'SMTP_PASS=""',
    'MAIL_FROM="Fund Tracker <no-reply@example.com>"'
  )
  [IO.File]::WriteAllLines($EnvFile, [string[]]$lines, $Utf8)
  Protect-File $EnvFile
} elseif ($PSBoundParameters.ContainsKey('Port')) {
  Set-EnvValue 'API_PORT' "$Port"
}

# ----------------------------- install, database, build -----------------------------

$hash = (Get-FileHash (Join-Path $App 'package-lock.json') -Algorithm SHA256).Hash
$installed = $null
if (Test-Path $LockHash) { $installed = (Get-Content $LockHash -Raw).Trim() }
if ($hash -ne $installed -or -not (Test-Path (Join-Path $App 'node_modules'))) {
  Run 'Installing packages' { npm ci --no-audit --no-fund }
  Set-Content -Path $LockHash -Value $hash
} else {
  Run 'Preparing the database client' { npm run db:generate -w @sft/api --silent }
}
Run 'Updating the database' { npm run db:migrate }
Run 'Building' { npm run build }

# ----------------------------- tunnel -----------------------------

$tunnel = Get-TunnelProcess
$url = $null
if ($named) {
  $url = $named.url
  if ($tunnel) {
    Say 'The tunnel is already running.'
  } else {
    Say "Starting the named tunnel ($url)"
    Remove-Item $TunnelLog -ErrorAction SilentlyContinue
    # the token goes in the environment, not on the command line where other programs could read it
    $env:TUNNEL_TOKEN = $named.token
    try {
      $tunnel = Start-Process -FilePath $cloudflared -ArgumentList 'tunnel', '--no-autoupdate', 'run' -RedirectStandardError $TunnelLog -PassThru -WindowStyle Hidden
    } finally { Remove-Item Env:\TUNNEL_TOKEN }
    Set-Content -Path $TunnelPid -Value $tunnel.Id
    $ok = $false
    for ($i = 0; $i -lt 60 -and -not $ok; $i++) {
      Start-Sleep -Seconds 1
      $ok = Select-String -Path $TunnelLog -Pattern 'Registered tunnel connection' -Quiet -ErrorAction SilentlyContinue
      if ($tunnel.HasExited) { break }
    }
    if (-not $ok) { throw "The named tunnel did not connect. Check the token and $TunnelLog" }
  }
} else {
  if ($tunnel) { $url = Get-QuickTunnelUrl }
  if ($url) {
    Say 'The tunnel is already running; keeping its address.'
  } else {
    if ($tunnel) { Stop-Process -Id $tunnel.Id }
    # Cloudflare sometimes refuses new quick tunnels for a while (status 429): wait and ask again
    $tries = 4
    for ($try = 1; $try -le $tries -and -not $url; $try++) {
      Say 'Starting a quick tunnel'
      Remove-Item $TunnelLog -ErrorAction SilentlyContinue
      $tunnel = Start-Process -FilePath $cloudflared -ArgumentList 'tunnel', '--no-autoupdate', '--url', "http://localhost:$Port" -RedirectStandardError $TunnelLog -PassThru -WindowStyle Hidden
      Set-Content -Path $TunnelPid -Value $tunnel.Id
      for ($i = 0; $i -lt 60 -and -not $url -and -not $tunnel.HasExited; $i++) {
        Start-Sleep -Seconds 1
        $url = Get-QuickTunnelUrl
      }
      if ($url) { break }
      Stop-Process -Id $tunnel.Id -ErrorAction SilentlyContinue
      Remove-Item $TunnelPid -ErrorAction SilentlyContinue
      $refused = Select-String -Path $TunnelLog -Pattern 'status 429' -Quiet -ErrorAction SilentlyContinue
      if (-not $refused) {
        $last = Get-Content $TunnelLog -Tail 1 -ErrorAction SilentlyContinue
        throw "The tunnel did not start: $last`nCheck the internet connection; the full log is $TunnelLog"
      }
      if ($try -lt $tries) {
        Say "Cloudflare is limiting new quick tunnels right now; trying again in a minute ($try of $($tries - 1))." 'Yellow'
        Start-Sleep -Seconds 60
      }
    }
    if (-not $url) {
      throw 'Cloudflare is still limiting new quick tunnels. Wait 15 minutes and run this again, or use a named tunnel (-TunnelToken and -PublicUrl) for a fixed address that this does not affect.'
    }
  }
}

# the page's link, for -Link and for whoever needs it later
Set-Content -Path $LinkFile -Value $url

# links in emails and QR codes use this address
Set-EnvValue 'WEB_URL' $url

# ----------------------------- run -----------------------------

Say 'Starting the app'
# node itself rather than npm start, so Ctrl+C stops it without a "Terminate batch job?" question
$appProcess = Start-Process -FilePath $node.Source -ArgumentList 'dist/index.js' -WorkingDirectory (Join-Path $App 'apps\api') -NoNewWindow -PassThru

$ready = $false
for ($i = 0; $i -lt 60 -and -not $ready -and -not $appProcess.HasExited; $i++) {
  Start-Sleep -Seconds 1
  $ready = Test-Health "http://localhost:$Port"
}
if (-not $ready) { throw 'The app did not start. See the messages above.' }

# a new quick-tunnel address can take a little while to reach the internet's name servers
$online = $false
for ($i = 0; $i -lt 12 -and -not $online; $i++) {
  $online = Test-PublicLink $url
  if (-not $online) { Start-Sleep -Seconds 5 }
}

$copied = $false
try { Set-Clipboard -Value $url; $copied = $true } catch { }
Show-Link $url
if ($online) {
  Write-Host '  The link works. If it does not open on this PC or this Wi-Fi at first, wait a few minutes (or try mobile data).'
} else {
  Write-Host "  The app runs, but the link does not answer yet. Try it in a minute; if it still fails, see $TunnelLog" -ForegroundColor Yellow
}
if ($copied) { Write-Host '  The link is copied: paste it in a browser or a message.' }
Write-Host "  It is also saved in $LinkFile; .\scripts\deploy-tunnel.cmd -Link shows it again."
Write-Host '  The first account to sign up becomes the adviser.'
Write-Host '  Keep this window open. Ctrl+C stops the app (the tunnel and its address stay for the next run).'
Write-Host ''

Wait-Process -Id $appProcess.Id
