[CmdletBinding()]
param([Parameter(Mandatory = $true)][string]$OutputDirectory)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version 3.0
if ($env:CI -cne 'true' -or $env:CIRCLECI -cne 'true' -or $env:CIRCLE_PROJECT_ID -cne '49c87d3b-aca9-4aa8-a995-1875ae7627bf' -or
    $env:CIRCLE_BRANCH -cne 'main' -or $env:CIRCLE_TAG -or $env:CIRCLE_SHA1 -cnotmatch '^[0-9a-f]{40}$' -or
    $env:PROCESSOR_ARCHITECTURE -cne 'AMD64' -or $env:ADEA_CI_RESOURCE_CLASS -cne 'windows.medium') {
  throw 'The unsigned Windows candidate must run on hosted Windows x64 for protected main.'
}
foreach ($name in @('CLOUDFLARE_ACCOUNT_ID', 'R2_ACCESS_KEY_ID', 'R2_SECRET_ACCESS_KEY', 'DESKTOP_UPDATE_SIGNING_KEY_B64', 'GITLAB_RELEASE_TOKEN', 'GITLAB_EVIDENCE_TOKEN', 'NPM_ID_TOKEN', 'NPM_TOKEN')) {
  Remove-Item -LiteralPath "Env:$name" -ErrorAction SilentlyContinue
}

$head = & git.exe --no-replace-objects rev-parse HEAD
if ($LASTEXITCODE -ne 0 -or $head -cne $env:CIRCLE_SHA1) { throw 'Source checkout mismatch.' }
$dirty = & git.exe status --porcelain --untracked-files=all
if ($LASTEXITCODE -ne 0 -or $dirty) { throw 'A clean verified source checkout is required.' }
if (Test-Path -LiteralPath $OutputDirectory) { throw 'Windows artifact output already exists.' }

$config = Get-Content -LiteralPath 'apps/desktop/release-config.json' -Raw | ConvertFrom-Json
if ($config.appName -cne 'Adea' -or $config.appId -cne 'dev.adea.desktop' -or
    $config.versionSource.kind -cne 'source-manifest' -or $config.versionSource.path -cne 'apps/desktop/package.json') {
  throw 'Unexpected protected Windows candidate identity.'
}
$version = (Get-Content -LiteralPath $config.versionSource.path -Raw | ConvertFrom-Json).version
if ($version -cnotmatch '^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$') { throw 'Invalid Adea candidate version.' }
$tag = "v$version"
$template = 'Adea-{tag}-windows-x64-Setup.exe'
$archiveTemplate = 'Adea-{tag}-windows-x64.tar.zst'
if ($config.platforms.'windows-x64' -cnotcontains $archiveTemplate) { throw 'Protected release config is missing the Windows archive.' }

$repo = (Get-Location).Path
$work = Join-Path ([IO.Path]::GetTempPath()) ('adea-win-' + [Guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $work | Out-Null
try {
  $env:RUNNER_TEMP = $work
  $env:ADEA_APP_RELEASE_VERSION = $version
  $manager = (Get-Content -LiteralPath 'package.json' -Raw | ConvertFrom-Json).packageManager
  if ($manager -cnotmatch '^bun@([0-9]+\.[0-9]+\.[0-9]+)$') { throw 'Expected a pinned Bun package manager.' }
  $bunVersion = $Matches[1]
  $tools = Join-Path $work 'tools'
  & npm.cmd install --prefix $tools --no-audit --no-fund "bun@$bunVersion"
  if ($LASTEXITCODE -ne 0) { throw 'Pinned Bun setup failed.' }
  $env:PATH = "$(Join-Path $tools 'node_modules/.bin');$env:PATH"
  $observedBun = & bun --version
  if ($LASTEXITCODE -ne 0 -or $observedBun -cne $bunVersion) { throw 'Unexpected Bun version.' }
  & bun install --frozen-lockfile
  if ($LASTEXITCODE -ne 0) { throw 'Locked Adea workspace install failed.' }

  $package = Join-Path $repo 'apps/desktop/node_modules/@adea-ai/app-framework-release-tools/dist'
  . (Join-Path $package 'windows-candidate-inputs.ps1')
  # Prepare the digest-verified CEF helper outside Electrobun's nested build process.
  # The post-build hook still verifies and installs it through the normal cache contract.
  $env:ADEA_CEF_HELPER_CACHE = Join-Path $work 'cef-helper'
  $cefCli = Join-Path $repo 'apps/desktop/node_modules/@adea-ai/app-framework/dist/cli/cef-helper-cli.js'
  $null = Assert-ReleaseWindowsFile $cefCli 64MB
  & (Join-Path $env:SystemRoot 'System32/tar.exe') --version
  if ($LASTEXITCODE -ne 0) { throw 'The native Windows SDK archive tool is not available.' }
  Write-Host 'Building the pinned Windows CEF helper in the job-local cache.'
  $prepareCef = [Diagnostics.Stopwatch]::StartNew()
  & bun $cefCli build
  if ($LASTEXITCODE -ne 0) { throw "Pinned Windows CEF helper preparation failed after $([int]$prepareCef.Elapsed.TotalSeconds)s." }
  Write-Host "Pinned Windows CEF helper is ready after $([int]$prepareCef.Elapsed.TotalSeconds)s."
  & bun run --cwd apps/desktop build:release
  if ($LASTEXITCODE -ne 0) { throw 'Native Adea Windows build failed.' }
  $built = Join-Path $repo 'apps/desktop/shell/artifacts'
  $builtArchive = Join-Path $built 'stable-win-x64-Adea.tar.zst'
  $null = Assert-ReleaseWindowsFile $builtArchive 1GB
  $archiveName = $archiveTemplate.Replace('{tag}', $tag)
  $archive = Join-Path $work $archiveName
  [IO.File]::Copy($builtArchive, $archive, $false)
  $members = Join-Path $work 'hutch'
  Expand-ReleaseHutchSetup (Join-Path $built 'win-x64-Adea-Setup.zip') $config.appName $members
  $zig = Get-ReleaseWindowsZig $work

  # Keep the public desktop-v1 ZIP matrix untouched until this EXE is qualified.
  $profile = @{
    dailyReleaseProfile = 'desktop-v2'
    appName = $config.appName
    appId = $config.appId
    platforms = @{ 'windows-x64' = @($template, $archiveTemplate) }
  }
  $profilePath = Join-Path $work 'candidate-profile.json'
  [IO.File]::WriteAllText($profilePath, ($profile | ConvertTo-Json -Compress -Depth 4), [Text.UTF8Encoding]::new($false))
  $exeName = $template.Replace('{tag}', $tag)
  $exe = Join-Path $work $exeName
  $cli = Join-Path $package 'cli.js'
  $null = Assert-ReleaseWindowsFile $cli 64MB
  & bun $cli build-windows-standalone $profilePath $tag $members $archive $zig.Path $zig.Sha256 $exe
  if ($LASTEXITCODE -ne 0) { throw 'Shared Windows standalone candidate build failed.' }
  $exeFile = Assert-ReleaseWindowsFile $exe 2GB
  $archiveFile = Assert-ReleaseWindowsFile $archive 1GB
  $receipt = @{
    schema = 'private-adea-windows-installer/v1'
    releaseAuthorized = $false
    signed = $false
    nativeClientInstallVerified = $false
    platform = 'windows-x64'
    tag = $tag
    sourceSha = $env:CIRCLE_SHA1
    artifacts = @(
      @{ name = $exeName; size = $exeFile.Length; sha256 = (Get-ReleaseWindowsSha256 $exe) }
      @{ name = $archiveName; size = $archiveFile.Length; sha256 = (Get-ReleaseWindowsSha256 $archive) }
    )
  }
  New-Item -ItemType Directory -Path $OutputDirectory | Out-Null
  [IO.File]::Copy($exe, (Join-Path $OutputDirectory $exeName), $false)
  [IO.File]::Copy($archive, (Join-Path $OutputDirectory $archiveName), $false)
  [IO.File]::WriteAllText((Join-Path $OutputDirectory 'private-windows-installer.json'),
    ($receipt | ConvertTo-Json -Compress -Depth 4), [Text.UTF8Encoding]::new($false))
} finally {
  Remove-Item -LiteralPath $work -Recurse -Force -ErrorAction SilentlyContinue
}
