// The native half of the Windows package-channel qualification (adea#291): it drives the real Scoop
// and WinGet through PowerShell, so it only runs on Windows, where
// `windows-channel-qualification.ts run` loads it. What it saw is judged there.
import { spawnSync } from 'node:child_process'

import type { Observed, Plan, writePlan } from './windows-channel-qualification.ts'

const APP_ID = 'dev.adea.desktop'

/** Runs a PowerShell script; its exit code and output, with a hard time limit. */
function ps(script: string, timeoutMs = 15 * 60_000) {
  const result = spawnSync(
    'powershell.exe',
    ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script],
    { encoding: 'utf8', timeout: timeoutMs }
  )
  const out = `${result.stdout ?? ''}${result.stderr ?? ''}`
  console.log(`> ${script.split('\n')[0]}\n${out.trim()}`)
  return { ok: result.status === 0 && !result.error, out: (result.stdout ?? '').trim() }
}

const quote = (path: string) => `'${path.replaceAll("'", "''")}'`
const appRoot = `$env:LOCALAPPDATA\\${APP_ID}\\stable`
const scoopPath = `$env:PATH = "$env:USERPROFILE\\scoop\\shims;$env:PATH";`
const wingetFlags = '--silent --accept-source-agreements --disable-interactivity'

export function wingetCommand(action: 'uninstall' | { manifestDir: string }): string {
  return action === 'uninstall'
    ? `winget uninstall --name Adea --exact ${wingetFlags}`
    : `winget install --manifest ${quote(action.manifestDir)} ${wingetFlags} --accept-package-agreements`
}

function installedVersion(): string {
  return ps(
    `$keys = 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*','HKLM:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*','HKLM:\\Software\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*'
     Get-ItemProperty $keys -ErrorAction SilentlyContinue | Where-Object { $_.DisplayName -like 'Adea*' } | Select-Object -First 1 -ExpandProperty DisplayVersion`
  ).out
}

const ownsUpdates = () =>
  ps(
    `if ((Get-Content -Raw "${appRoot}\\app\\.package-manager" -ErrorAction SilentlyContinue).Trim() -eq 'winget') { exit 0 } else { exit 1 }`
  ).ok

function wingetInstall(manifestDir: string): boolean {
  return ps(wingetCommand({ manifestDir })).ok
}

function wingetUninstall(): boolean {
  const removed = ps(wingetCommand('uninstall')).ok
  return (
    removed && installedVersion() === '' && !ps(`Test-Path "${appRoot}\\app"`).out.includes('True')
  )
}

function launch(): boolean {
  return ps(
    `$exe = Get-ChildItem -Path "${appRoot}\\app" -Recurse -Filter launcher.exe -ErrorAction SilentlyContinue | Select-Object -First 1
     if (-not $exe) { exit 1 }
     $p = Start-Process -FilePath $exe.FullName -PassThru
     Start-Sleep -Seconds 30
     $alive = -not $p.HasExited
     Get-Process | Where-Object { $_.Path -and $_.Path.StartsWith("${appRoot}") } | Stop-Process -Force -ErrorAction SilentlyContinue
     if ($alive) { exit 0 } else { exit 1 }`
  ).ok
}

/** Windows only: the native Scoop and WinGet runs. */
export function observe(
  plan: Plan,
  files: ReturnType<typeof writePlan>,
  previous?: ReturnType<typeof writePlan> & { tag: string }
): Observed {
  const host = ps(
    `$os = Get-CimInstance Win32_OperatingSystem; "GitHub-hosted windows-2025 runner: $($os.Caption) build $($os.BuildNumber) (Windows Server, the Windows 11 24H2 base)"`
  ).out
  const windowsBuild = Number(ps('[Environment]::OSVersion.Version.Build').out) || 0

  ps(
    `if (-not (Get-Command scoop -ErrorAction SilentlyContinue)) { iex "& {$(irm get.scoop.sh)} -RunAsAdmin" }; ${scoopPath} scoop install 7zip zstd`
  )
  const installed = ps(`${scoopPath} scoop install ${quote(files.scoopManifest)}`).ok
  const shim = ps(
    `${scoopPath} if (Get-Command adea -ErrorAction SilentlyContinue) { exit 0 } else { exit 1 }`
  ).ok
  const managerMarker = ps(
    `${scoopPath} $dir = scoop prefix adea; if ((Get-Content -Raw (Join-Path $dir '.package-manager')) -eq 'scoop') { exit 0 } else { exit 1 }`
  ).ok
  const uninstalled =
    ps(`${scoopPath} scoop uninstall adea`).ok &&
    !ps(
      `${scoopPath} if (Test-Path "$env:USERPROFILE\\scoop\\apps\\adea") { 'present' }`
    ).out.includes('present')

  ps(
    'winget --version; if ($LASTEXITCODE -ne 0) { Install-PackageProvider NuGet -Force | Out-Null; Install-Module Microsoft.WinGet.Client -Force -Scope AllUsers; Repair-WinGetPackageManager -AllUsers -Latest }'
  )
  ps('winget settings --enable LocalManifestFiles')
  const want = plan.tag.slice(1)
  const fresh = wingetInstall(files.wingetDir)
  const freshInstall = fresh && installedVersion() === want
  let managerOwnsUpdates = ownsUpdates()
  const launched = freshInstall && launch()
  const uninstall = wingetUninstall()
  let upgrade: boolean | null = null
  let profileRetained: boolean | null = null
  let upgradeUnattended = true
  if (previous) {
    const before = wingetInstall(previous.wingetDir)
    const fromExpectedVersion = before && installedVersion() === previous.tag.slice(1)
    ps(
      `New-Item -ItemType Directory -Force "${appRoot}" | Out-Null; Set-Content -LiteralPath "${appRoot}\\qualification-sentinel" -Value '${plan.tag}'`
    )
    const after = wingetInstall(files.wingetDir)
    upgradeUnattended = before && after
    managerOwnsUpdates = managerOwnsUpdates && ownsUpdates()
    upgrade = fromExpectedVersion && after && installedVersion() === want
    profileRetained = ps(
      `if ((Get-Content -Raw "${appRoot}\\qualification-sentinel" -ErrorAction SilentlyContinue).Trim() -eq '${plan.tag}') { exit 0 } else { exit 1 }`
    ).ok
    wingetUninstall()
  }
  const authenticode = ps(
    `$f = Join-Path $env:TEMP ${quote(plan.winget.name)}; Invoke-WebRequest -UseBasicParsing -Uri ${quote(`https://adea.dev/releases/adea/${plan.tag}/${plan.winget.name}`)} -OutFile $f; (Get-AuthenticodeSignature $f).Status`
  ).out.endsWith('Valid')
  return {
    host,
    windowsBuild,
    scoop: { installed, shim, managerMarker, uninstalled },
    winget: {
      freshInstall,
      launch: launched,
      upgrade,
      profileRetained,
      managerOwnsUpdates,
      unattended: fresh && upgradeUnattended,
      uninstall,
      authenticode,
    },
  }
}
