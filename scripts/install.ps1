# Installs the Adea desktop app from a GitHub Release on Windows. Needs only
# PowerShell 5.1+. Ported from T3 Code's installer (MIT,
# https://github.com/pingdotgg/t3code).
#
#   irm https://adea.dev/install.ps1 | iex
#
# Environment:
#   ADEA_CHANNEL            release to follow: stable or daily (default: stable)
#   ADEA_VERSION            exact release, such as v2026.10.28 (overrides ADEA_CHANNEL)
#   ADEA_RELEASE_API_URL    GitHub API for the repository (default: api.github.com)
#   ADEA_RELEASE_BASE_URL   mirror for releases/download (default: GitHub)
#
# Each release publishes one Windows x64 build, the Setup ZIP. The download is
# checked against the SHA-256 digest GitHub records for the release asset, then
# Adea-Setup.exe installs Adea under %LOCALAPPDATA%\dev.adea.desktop and opens it.
$ErrorActionPreference = "Stop"
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12

$repo = "adea-ai/adea"
$apiUrl = if ($env:ADEA_RELEASE_API_URL) { $env:ADEA_RELEASE_API_URL.TrimEnd("/") } else { "https://api.github.com/repos/$repo" }
$baseUrl = if ($env:ADEA_RELEASE_BASE_URL) { $env:ADEA_RELEASE_BASE_URL.TrimEnd("/") } else { "https://github.com/$repo/releases/download" }
$headers = @{ "User-Agent" = "adea-install"; "Accept" = "application/vnd.github+json" }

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
if ($interactive) {
  [Console]::Error.WriteLine("`n  ${bold}Adea$reset  ${muted}desktop installer$reset`n")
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
  $release = Get-Release "$apiUrl/releases/tags/$version" "there is no Adea release $version"
} else {
  switch ($channel) {
    # The promoter marks only a qualified all-platform daily as Latest.
    "stable" { $release = Get-Release "$apiUrl/releases/latest" "could not find the latest Stable release" }
    "daily" {
      # Dailies carry plain calendar tags; per-commit -dev.N builds are macOS-only
      # and source versions such as v0.108.0 are not app releases.
      $releases = Invoke-RestMethod -Uri "$apiUrl/releases?per_page=50" -Headers $headers
      $release = $releases | Where-Object { -not $_.draft -and $_.tag_name -match '^v\d{4}\.\d+\.\d+$' } | Select-Object -First 1
      if (-not $release) { Fail "could not find a Daily release; set ADEA_VERSION" }
    }
    default { Fail "ADEA_CHANNEL must be stable or daily" }
  }
}
$tag = $release.tag_name
if (-not $tag) { Fail "the release lookup returned no tag" }
$asset = "Adea-$tag-$build"
$digest = ($release.assets | Where-Object { $_.name -eq $asset } | Select-Object -First 1).digest
if (-not $digest -or -not $digest.StartsWith("sha256:")) { Fail "release $tag has no $build build with a published checksum" }
$expected = $digest.Substring(7).ToLowerInvariant()

$staging = Join-Path ([System.IO.Path]::GetTempPath()) ("adea-install-" + [System.IO.Path]::GetRandomFileName())
New-Item -ItemType Directory -Path $staging | Out-Null
try {
  if ($interactive) { [Console]::Error.Write("`r$esc[2K") }
  [Console]::Error.WriteLine("  ${muted}Installing$reset Adea $bold$tag$reset`n")
  Step "Downloading..."
  $zip = Join-Path $staging $asset
  Fetch "$baseUrl/$tag/$asset" $zip

  Step "Verifying the download..."
  $actual = (Get-FileHash -Algorithm SHA256 $zip).Hash.ToLowerInvariant()
  if ($actual -ne $expected) { Fail "checksum mismatch for $asset" }

  Step "Extracting the installer..."
  # The archive module reads the global preference, not the caller's local scope.
  $savedProgress = $global:ProgressPreference
  try {
    $global:ProgressPreference = "SilentlyContinue"
    Expand-Archive -Path $zip -DestinationPath $staging -Force
  } finally { $global:ProgressPreference = $savedProgress }
  $setup = Join-Path $staging "Adea-Setup.exe"
  # The EXE reads its payload from the hidden .installer folder beside it.
  if (-not (Test-Path $setup) -or -not (Test-Path (Join-Path $staging ".installer\Adea-Setup.tar.zst"))) {
    Fail "$asset has no installer"
  }

  Step "Running the installer..."
  if ($interactive) { [Console]::Error.Write("`r$esc[2K") }
  # Wait for the installer itself, not the Adea window it opens when it is done.
  $process = Start-Process -FilePath $setup -WorkingDirectory $staging -PassThru
  $process.WaitForExit()
  if ($process.ExitCode -ne 0) { Fail "the Adea installer did not finish (exit $($process.ExitCode))" }
  [Console]::Error.WriteLine("  ${green}Installed Adea $tag$reset`n")
} finally {
  if (Test-Path $staging) { Remove-Item $staging -Recurse -Force -ErrorAction SilentlyContinue }
}
