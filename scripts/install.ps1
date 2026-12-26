# Installs Adea Desktop, or Adea Server (the headless `adea` command), from an Adea
# release on adea.dev on Windows. Needs only PowerShell 5.1+ (and, for Adea Server, the tar.exe
# Windows 10 1803+ ships). Ported from T3 Code's installer (MIT,
# https://github.com/pingdotgg/t3code).
#
#   irm https://adea.dev/install.ps1 | iex
#   $env:ADEA_INSTALL = "server"; irm https://adea.dev/install.ps1 | iex
#
# Environment:
#   ADEA_INSTALL            what to install: desktop (Adea Desktop) or server (Adea Server)
#                           (default: desktop; cli, the old name for server, still works)
#   ADEA_CHANNEL            release to follow: stable or daily (default: stable,
#                           or daily while no Stable release exists yet)
#   ADEA_VERSION            exact release, such as v0.112.0 (overrides ADEA_CHANNEL)
#   ADEA_RELEASE_URL        where releases are published (default: https://adea.dev/releases/adea)
#   ADEA_CLI_HOME           server only: where Adea Server releases are unpacked and the
#                           adea.cmd shim lives (default: %LOCALAPPDATA%\Programs\adea-cli)
#
# Each release publishes one Windows x64 Adea Desktop build, a standalone Setup EXE or legacy ZIP, plus the
# qualified Adea Server archive (adea-cli-<tag>-windows-x64.tar.gz). Each release
# folder <tag>/ holds its files and a release.json that lists their SHA-256
# digests; channels/<channel>.json is a copy of the newest release.json on that
# channel. The download is checked against the digest the release lists.
# Adea Desktop's Adea-Setup.exe installs it under %LOCALAPPDATA%\dev.adea.desktop
# and opens it; Adea Server is unpacked under ADEA_CLI_HOME and its bin directory's
# adea.cmd shim is added to the user PATH.
$ErrorActionPreference = "Stop"
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12

$releaseUrl = if ($env:ADEA_RELEASE_URL) { $env:ADEA_RELEASE_URL.TrimEnd("/") } else { "https://adea.dev/releases/adea" }
$headers = @{ "User-Agent" = "adea-install"; "Accept" = "application/json" }

function Fail([string] $message) {
  Write-Error "adea install: $message"
  exit 1
}

$terminal = -not [Console]::IsErrorRedirected -and $env:TERM -ne "dumb"
$interactive = $terminal -and $Host.UI.SupportsVirtualTerminal
if ($interactive) {
  # Legacy code pages may support ANSI escapes but not the bar glyphs.
  $glyphs = -join [char[]](0x25A0, 0x00B7)
  $encoding = [Console]::Error.Encoding
  $interactive = $encoding.GetString($encoding.GetBytes($glyphs)) -eq $glyphs
}
$esc = [char]27
$reset = $bold = $muted = $accent = $green = ""
if ($interactive -and -not $env:NO_COLOR) {
  $reset = "$esc[0m"; $bold = "$esc[1m"; $muted = "$esc[2m"
  $accent = "$esc[94m"; $green = "$esc[32m"
}
function Step([string] $message) {
  if ($interactive) { [Console]::Error.Write("`r$esc[2K  $muted$message$reset") }
  else { [Console]::Error.WriteLine("  $message") }
}
function Draw-Download([long] $bytes, [long] $total) {
  if (-not $interactive) { return }
  $columns = [Console]::WindowWidth
  if ($columns -le 0) { $columns = 80 }
  if ($total -gt 0 -and $columns -ge 9) {
    $percent = [Math]::Min(100, [Math]::Floor($bytes * 100.0 / $total))
    $width = [Math]::Min(32, $columns - 8)
    $filled = [int][Math]::Floor($percent * $width / 100)
    $bar = ([string][char]0x25A0) * $filled
    $rest = ([string][char]0x00B7) * ($width - $filled)
    $sizes = ("  {0:F1} / {1:F1} MB" -f ($bytes / 1MB), ($total / 1MB))
    if ($width + 7 + $sizes.Length -ge $columns) { $sizes = "" }
    [Console]::Error.Write(("`r$esc[2K  $accent$bar$reset$muted$rest$reset {0,3}%" -f $percent) + "$muted$sizes$reset")
  } else {
    $line = if ($columns -ge 32) { "  Downloading  {0:F1} MB" -f ($bytes / 1MB) } else { "  {0:F1} MB" -f ($bytes / 1MB) }
    [Console]::Error.Write("`r$esc[2K" + $line.Substring(0, [Math]::Min($line.Length, $columns - 1)))
  }
}
function Fetch([string] $uri, [string] $destination) {
  if (-not $interactive) {
    $ProgressPreference = if ($terminal) { "Continue" } else { "SilentlyContinue" }
    Invoke-WebRequest -Uri $uri -OutFile $destination -UseBasicParsing -Headers @{ "User-Agent" = "adea-install" }
    return
  }
  Add-Type -AssemblyName System.Net.Http
  $client = New-Object System.Net.Http.HttpClient
  $client.DefaultRequestHeaders.UserAgent.ParseAdd("adea-install")
  $response = $source = $file = $null
  try {
    $response = $client.GetAsync($uri, [System.Net.Http.HttpCompletionOption]::ResponseHeadersRead).GetAwaiter().GetResult()
    $response.EnsureSuccessStatusCode() | Out-Null
    $source = $response.Content.ReadAsStreamAsync().GetAwaiter().GetResult()
    $file = [IO.File]::Create($destination)
    $buffer = New-Object byte[] 65536
    $bytes = 0L
    $clock = [Diagnostics.Stopwatch]::StartNew()
    Draw-Download 0 $response.Content.Headers.ContentLength
    while (($count = $source.Read($buffer, 0, $buffer.Length)) -gt 0) {
      $file.Write($buffer, 0, $count)
      $bytes += $count
      if ($clock.ElapsedMilliseconds -ge 100) {
        Draw-Download $bytes $response.Content.Headers.ContentLength
        $clock.Restart()
      }
    }
    Draw-Download $bytes $bytes
    [Console]::Error.WriteLine()
  } finally {
    if ($file) { $file.Dispose() }
    if ($source) { $source.Dispose() }
    if ($response) { $response.Dispose() }
    $client.Dispose()
  }
}
function Get-Release([string] $uri, [string] $missing) {
  try {
    return Invoke-RestMethod -Uri $uri -Headers $headers
  } catch {
    if ($_.Exception.Response -and $_.Exception.Response.StatusCode.value__ -eq 404) { Fail $missing }
    throw
  }
}
$product = if ($env:ADEA_INSTALL) { $env:ADEA_INSTALL } else { "desktop" }
switch ($product) {
  "desktop" { $title = "Desktop installer"; $label = "Adea Desktop" }
  { $_ -in "server", "cli" } { $product = "server"; $title = "Server installer"; $label = "Adea Server" }
  default { Fail "ADEA_INSTALL must be desktop or server" }
}
if ($interactive) {
  [Console]::Error.WriteLine("`n  ${bold}Adea$reset  $muted$title$reset`n")
}
Step "Finding your release..."

# The release matrix ships Windows x64 only. PROCESSOR_ARCHITEW6432 bypasses
# WOW64 emulation; 5.1 hosts can lack RuntimeInformation's required .NET version.
$rawArch = if ($env:PROCESSOR_ARCHITEW6432) { $env:PROCESSOR_ARCHITEW6432 } else { $env:PROCESSOR_ARCHITECTURE }
if ($rawArch -ne "AMD64") { Fail "Adea for Windows is built for x64 only; there is no $rawArch build" }
$build = "windows-x64-Setup.zip"

$channel = if ($env:ADEA_CHANNEL) { $env:ADEA_CHANNEL } else { "stable" }
$version = $env:ADEA_VERSION
if ($version) {
  if (-not $version.StartsWith("v")) { $version = "v$version" }
  if ($version -notmatch '^v\d+\.\d+\.\d+(-dev\.\d+)?$') { Fail "ADEA_VERSION must be a release tag such as v0.112.0" }
  $release = Get-Release "$releaseUrl/$version/release.json" "there is no Adea release $version"
} else {
  switch ($channel) {
    "stable" { $name = "Stable" }
    "daily" { $name = "Daily" }
    default { Fail "ADEA_CHANNEL must be stable or daily" }
  }
  # The release scripts write the channel pointer last, after every file is uploaded.
  # A build becomes the channel's only once it passes that channel's gate, so a missing pointer
  # is never filled in from the ledger; the newest published build is named for ADEA_VERSION.
  $missingChannel = $false
  $release = $null
  try {
    $release = Invoke-RestMethod -Uri "$releaseUrl/channels/$channel.json" -Headers $headers
  } catch {
    if (-not ($_.Exception.Response -and $_.Exception.Response.StatusCode.value__ -eq 404)) { throw }
    $missingChannel = $true
  }
  if ($missingChannel -and -not $env:ADEA_CHANNEL) {
    # Before the first Stable, a plain install takes the Daily, which passed its own channel's
    # gate. A channel asked for by name is never swapped for another.
    try {
      $release = Invoke-RestMethod -Uri "$releaseUrl/channels/daily.json" -Headers $headers
      $missingChannel = $false
    } catch {
      if (-not ($_.Exception.Response -and $_.Exception.Response.StatusCode.value__ -eq 404)) { throw }
    }
    if ($release) {
      if ($interactive) { [Console]::Error.Write("`r$esc[2K") }
      [Console]::Error.WriteLine("  There is no Stable release yet, so this installs the newest Daily.")
    }
  }
  if ($missingChannel) {
    $newest = $null
    try {
      $ledger = Invoke-RestMethod -Uri "$releaseUrl/index.json" -Headers $headers
      $newest = @($ledger.releases | Where-Object { $_.tag -is [string] -and $_.tag -match '^v\d+\.\d+\.\d+(-dev\.\d+)?$' -and $_.publishedAt } | Sort-Object -Property publishedAt -Descending)[0]
    } catch { }
    if ($newest) { Fail "there is no $name release yet; the newest published build is $($newest.tag): set ADEA_VERSION=$($newest.tag)" }
    Fail "there is no $name release yet; set ADEA_VERSION"
  }
}
$tag = $release.tag
if (-not ($tag -is [string]) -or $tag -notmatch '^v\d+\.\d+\.\d+(-dev\.\d+)?$') { Fail "the release lookup returned no tag; check the release manifest or set ADEA_VERSION to an exact published release" }
if ($version -and $tag -cne $version) { Fail "release manifest for $version names $tag; refusing to install a different release" }
if ($product -eq "server") {
  # The Adea Server archive holds one directory named after it: <root>\bin\adea.cmd runs it.
  $build = "windows-x64 Adea Server"
  $root = "adea-cli-$tag-windows-x64"
  $asset = "$root.tar.gz"
} else {
  # Keep the ZIP path for releases that list it. Hosted releases can ship just the standalone EXE.
  if ($release.assets.name -notcontains "Adea-$tag-$build") { $build = "windows-x64-Setup.exe" }
  $asset = "Adea-$tag-$build"
}
$expected = ($release.assets | Where-Object { $_.name -eq $asset } | Select-Object -First 1).sha256
if (-not ($expected -is [string]) -or $expected -notmatch '^[0-9a-f]{64}$') { Fail "release $tag has no $build build with a published checksum" }

$staging = Join-Path ([System.IO.Path]::GetTempPath()) ("adea-install-" + [System.IO.Path]::GetRandomFileName())
New-Item -ItemType Directory -Path $staging | Out-Null
try {
  if ($interactive) { [Console]::Error.Write("`r$esc[2K") }
  [Console]::Error.WriteLine("  ${muted}Installing$reset $label $bold$tag$reset`n")
  Step "Downloading..."
  $download = Join-Path $staging $asset
  Fetch "$releaseUrl/$tag/$asset" $download

  Step "Verifying the download..."
  $actual = (Get-FileHash -Algorithm SHA256 $download).Hash.ToLowerInvariant()
  if ($actual -ne $expected) { Fail "checksum mismatch for $asset" }

  if ($product -eq "server") {
    Step "Unpacking Adea Server..."
    $tar = Join-Path $env:SystemRoot "System32\tar.exe"
    if (-not (Test-Path $tar)) { Fail "tar.exe is required (Windows 10 1803 or later)" }
    & $tar -xzf $download -C $staging
    if ($LASTEXITCODE -ne 0) { Fail "could not unpack $asset" }
    $launcher = Join-Path $staging "$root\bin\adea.cmd"
    if (-not (Test-Path $launcher)) { Fail "$asset has no adea launcher" }
    $reported = & $launcher --version
    if ($LASTEXITCODE -ne 0 -or "$reported".Trim() -ne $tag.Substring(1)) { Fail "the Adea Server in $asset does not run on this machine" }
    $cliHome = if ($env:ADEA_CLI_HOME) { $env:ADEA_CLI_HOME } else { Join-Path $env:LOCALAPPDATA "Programs\adea-cli" }
    $bin = Join-Path $cliHome "bin"
    New-Item -ItemType Directory -Force -Path $cliHome, $bin | Out-Null
    # Move the verified tree in under a temporary name, then rename it into
    # place, so a release directory is either absent or complete.
    $target = Join-Path $cliHome $root
    $incoming = Join-Path $cliHome ".$root.new"
    if (Test-Path $incoming) { Remove-Item $incoming -Recurse -Force }
    Move-Item (Join-Path $staging $root) $incoming
    if (Test-Path $target) { Remove-Item $target -Recurse -Force }
    Rename-Item $incoming $root
    # The shim on PATH names one release; replacing it is a single rename.
    $shim = Join-Path $bin "adea.cmd"
    $previous = if (Test-Path $shim) { Get-Content -Raw $shim } else { "" }
    $next = Join-Path $bin ".adea.cmd.new"
    Set-Content -Path $next -Encoding ASCII -Value "@echo off`r`n`"%~dp0..\$root\bin\adea.cmd`" %*"
    Move-Item -Force $next $shim
    # Keep the release just replaced (a service may still run it) and drop older ones.
    Get-ChildItem -Directory -Path $cliHome -Filter "adea-cli-*" | Where-Object {
      $_.Name -ne $root -and -not $previous.Contains("\$($_.Name)\")
    } | Remove-Item -Recurse -Force -ErrorAction SilentlyContinue
    $userPath = [Environment]::GetEnvironmentVariable("Path", "User")
    $entries = if ($userPath) { $userPath.Split(";") } else { @() }
    if ($entries -notcontains $bin) {
      [Environment]::SetEnvironmentVariable("Path", (($entries + $bin) | Where-Object { $_ }) -join ";", "User")
    }
    if (($env:Path.Split(";")) -notcontains $bin) { $env:Path = "$env:Path;$bin" }
    if ($interactive) { [Console]::Error.Write("`r$esc[2K") }
    [Console]::Error.WriteLine("  ${green}Installed Adea Server $tag$reset at $shim`n")
    Write-Output "  Next: ${bold}adea login$reset, then ${bold}adea serve$reset. New terminals find adea on PATH."
    return
  }

  if ($build -eq "windows-x64-Setup.exe") {
    $setup = $download
  } else {
    Step "Extracting the installer..."
    # The archive module reads the global preference, not the caller's local scope.
    $savedProgress = $global:ProgressPreference
    try {
      $global:ProgressPreference = "SilentlyContinue"
      Expand-Archive -Path $download -DestinationPath $staging -Force
    } finally { $global:ProgressPreference = $savedProgress }
    $setup = Join-Path $staging "Adea-Setup.exe"
    # The EXE reads its payload from the hidden .installer folder beside it.
    if (-not (Test-Path $setup) -or -not (Test-Path (Join-Path $staging ".installer\Adea-Setup.tar.zst"))) {
      Fail "$asset has no installer"
    }
  }

  Step "Running the installer..."
  if ($interactive) { [Console]::Error.Write("`r$esc[2K") }
  # Wait for the installer itself, not the Adea window it opens when it is done. Its progress
  # window otherwise ends on an "Installation complete" dialog that waits for a click, which
  # hangs unattended installs; the script reports the result itself, so the dialog closes.
  $savedAutoclose = $env:ELECTROBUN_INSTALLER_UI_AUTOCLOSE
  try {
    $env:ELECTROBUN_INSTALLER_UI_AUTOCLOSE = "1"
    $process = Start-Process -FilePath $setup -WorkingDirectory $staging -PassThru
  } finally { $env:ELECTROBUN_INSTALLER_UI_AUTOCLOSE = $savedAutoclose }
  $process.WaitForExit()
  if ($process.ExitCode -ne 0) { Fail "the Adea installer did not finish (exit $($process.ExitCode))" }
  [Console]::Error.WriteLine("  ${green}Installed Adea Desktop $tag$reset`n")
} finally {
  if (Test-Path $staging) { Remove-Item $staging -Recurse -Force -ErrorAction SilentlyContinue }
}
