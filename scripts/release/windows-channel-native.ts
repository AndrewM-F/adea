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

type Run = (script: string) => { ok: boolean; out: string }

const associations = 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Policies\\Associations'

/**
 * WinGet marks an installer from a local manifest as downloaded from the internet, and Windows then
 * asks "Open File - Security Warning" before it starts an unsigned one. Nobody can answer that here,
 * so WinGet waits until the time limit. winget-pkgs' own Tools/SandboxTest.ps1 sets the same policy.
 * Packages from the public WinGet source are trusted and never ask. Answers how to undo it.
 */
function allowUnsignedInstallers(run: Run): () => void {
  const before = run(
    `$ErrorActionPreference = 'Stop'
     $key = '${associations}'
     if (-not (Test-Path -LiteralPath $key)) { New-Item -Path $key -Force | Out-Null }
     $old = (Get-Item -LiteralPath $key).GetValue('ModRiskFileTypes')
     Set-ItemProperty -LiteralPath $key -Name ModRiskFileTypes -Value ((@($old, '.exe') | Where-Object { $_ }) -join ';')
     "$old"`
  )
  if (!before.ok) throw new Error('Cannot let WinGet start an unsigned installer')
  return () => {
    run(
      before.out
        ? `Set-ItemProperty -LiteralPath '${associations}' -Name ModRiskFileTypes -Value ${quote(before.out)} -ErrorAction Stop`
        : `Remove-ItemProperty -LiteralPath '${associations}' -Name ModRiskFileTypes -ErrorAction Stop`
    )
  }
}

// Distinguish an empty registration list from a failed query or a missing DisplayVersion.
function installedVersion(run: Run): string | undefined {
  const result = run(
    `$ErrorActionPreference = 'Stop'
     $keys = 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall','HKLM:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall','HKLM:\\Software\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall'
     $apps = @(foreach ($key in $keys) {
       if (Test-Path -LiteralPath $key) {
         Get-ItemProperty "$key\\*" | Where-Object { $_.DisplayName -like 'Adea*' }
       }
     })
     if ($apps.Count -eq 0) { 'absent' }
     elseif ($apps.Count -eq 1 -and $apps[0].DisplayVersion -match '^[0-9]+[.][0-9]+[.][0-9]+$') { $apps[0].DisplayVersion }
     else { exit 1 }`
  )
  return result.ok ? result.out : undefined
}

const ownsUpdates = (run: Run) =>
  run(
    `$ErrorActionPreference = 'Stop'
     if ((Get-Content -LiteralPath "${appRoot}\\app\\.package-manager" -Raw).Trim() -eq 'winget') { exit 0 } else { exit 1 }`
  ).ok

function wingetUninstall(run: Run): boolean {
  if (!run(wingetCommand('uninstall')).ok || installedVersion(run) !== 'absent') return false
  const path = run(`Test-Path -LiteralPath "${appRoot}\\app" -ErrorAction Stop`)
  return path.ok && path.out === 'False'
}

function launch(run: Run): boolean {
  return run(
    `$exe = Get-ChildItem -Path "${appRoot}\\app" -Recurse -Filter launcher.exe -ErrorAction SilentlyContinue | Select-Object -First 1
     if (-not $exe) { exit 1 }
     $p = Start-Process -FilePath $exe.FullName -PassThru -ErrorAction Stop
     Start-Sleep -Seconds 30
     $alive = $null -ne $p -and $p.HasExited -eq $false
     Get-Process | Where-Object { $_.Path -and $_.Path.StartsWith("${appRoot}") } | Stop-Process -Force -ErrorAction SilentlyContinue
     if ($alive) { exit 0 } else { exit 1 }`
  ).ok
}

/** Installs, launches, upgrades and uninstalls the Setup.exe with WinGet. */
function observeWinget(
  plan: Pick<Plan, 'tag'>,
  files: ReturnType<typeof writePlan>,
  previous: (ReturnType<typeof writePlan> & { tag: string }) | undefined,
  run: Run
): Omit<Observed['winget'], 'authenticode'> {
  const want = plan.tag.slice(1)
  const fresh = run(wingetCommand({ manifestDir: files.wingetDir })).ok
  const freshInstall = fresh && installedVersion(run) === want
  let managerOwnsUpdates = freshInstall && ownsUpdates(run)
  let launched = freshInstall && launch(run)
  let uninstall = wingetUninstall(run)
  let upgrade: boolean | null = null
  let profileRetained: boolean | null = null
  let upgradeUnattended = false
  if (previous && uninstall) {
    const before = run(wingetCommand({ manifestDir: previous.wingetDir })).ok
    const fromExpectedVersion = before && installedVersion(run) === previous.tag.slice(1)
    const predecessorOwned = fromExpectedVersion && ownsUpdates(run)
    const seeded =
      predecessorOwned &&
      run(
        `Set-Content -LiteralPath "${appRoot}\\qualification-sentinel" -Value '${plan.tag}' -ErrorAction Stop`
      ).ok
    const after = seeded && run(wingetCommand({ manifestDir: files.wingetDir })).ok
    upgradeUnattended = before && after
    upgrade = after && installedVersion(run) === want
    const targetOwned = upgrade && ownsUpdates(run)
    managerOwnsUpdates = managerOwnsUpdates && predecessorOwned && targetOwned
    const relaunched = upgrade && launch(run)
    launched = launched && relaunched
    profileRetained =
      upgrade &&
      run(
        `$ErrorActionPreference = 'Stop'
       if ((Get-Content -LiteralPath "${appRoot}\\qualification-sentinel" -Raw).Trim() -eq '${plan.tag}') { exit 0 } else { exit 1 }`
      ).ok
    // Always attempt cleanup, including after a failed launch or profile check.
    uninstall = wingetUninstall(run)
  }
  return {
    freshInstall,
    launch: launched,
    upgrade,
    profileRetained,
    managerOwnsUpdates,
    unattended: fresh && upgradeUnattended,
    uninstall,
  }
}

/** Runs a published Setup.exe the way scripts/install.ps1 does; downloads it first. */
const setupCommand = (tag: string, name: string) =>
  `$ErrorActionPreference = 'Stop'
     $f = Join-Path $env:TEMP ${quote(name)}
     if (-not (Test-Path -LiteralPath $f)) { Invoke-WebRequest -UseBasicParsing -Uri ${quote(`https://adea.dev/releases/adea/${tag}/${name}`)} -OutFile $f }
     $env:ELECTROBUN_INSTALLER_UI_AUTOCLOSE = '1'
     $p = Start-Process -FilePath $f -WorkingDirectory $env:TEMP -PassThru
     $null = $p.Handle # without it, ExitCode can stay empty
     # A failed Setup leaves a message open that waits for a click.
     if (-not $p.WaitForExit(300000)) { $p.Kill(); 'Setup did not finish'; exit 1 }
     "Setup exited with $($p.ExitCode)"
     exit $p.ExitCode`

const appProcesses = `Get-Process | Where-Object { $_.Path -and $_.Path.StartsWith("${appRoot}\\app\\") }`

/**
 * Setup run by hand over an open Adea. Setup opens Adea when it finishes, so whoever installs the
 * next version usually still has the last one open. Without an older release it runs over itself.
 */
function observeSetup(
  plan: Pick<Plan, 'tag' | 'winget'>,
  previous: { tag: string } | undefined,
  run: Run
): Observed['setup'] {
  const from = previous?.tag ?? plan.tag
  const first = run(setupCommand(from, plan.winget.name.replace(plan.tag, from))).ok
  const opened =
    first &&
    run(
      `Start-Sleep -Seconds 20
     $open = @(${appProcesses})
     $open | ForEach-Object { "$($_.Id) $($_.Path)" }
     if ($open.Count -gt 0) { exit 0 } else { exit 1 }`
    ).ok
  const again = () =>
    run(setupCommand(plan.tag, plan.winget.name)).ok && installedVersion(run) === plan.tag.slice(1)
  const overOpenApp = opened && again()
  if (opened && !overOpenApp) {
    // Only for the log: whether the open app was the reason.
    run(`${appProcesses} | Stop-Process -Force; Start-Sleep -Seconds 5; 'Adea closed'`)
    console.log(`Setup ${again() ? 'works' : 'also fails'} once Adea is closed`)
  }
  return { overOpenApp, uninstall: wingetUninstall(run) }
}

/** Windows only: the native Scoop, WinGet and Setup runs. */
export function observe(
  plan: Pick<Plan, 'tag' | 'winget'>,
  files: ReturnType<typeof writePlan>,
  previous?: ReturnType<typeof writePlan> & { tag: string },
  run: Run = ps
): Observed {
  const os = run(
    `$os = Get-CimInstance Win32_OperatingSystem -ErrorAction Stop
     [pscustomobject]@{ caption = $os.Caption; productType = [int]$os.ProductType; build = [int]$os.BuildNumber; architecture = [System.Runtime.InteropServices.RuntimeInformation]::OSArchitecture.ToString() } | ConvertTo-Json -Compress`
  )
  if (!os.ok) throw new Error('Cannot determine the Windows host')
  const windows: Observed['windows'] = JSON.parse(os.out)
  const host = `${windows.caption} build ${windows.build} (${windows.architecture}, ProductType ${windows.productType})`

  run(
    `if (-not (Get-Command scoop -ErrorAction SilentlyContinue)) { iex "& {$(irm get.scoop.sh)} -RunAsAdmin" }; ${scoopPath} scoop install 7zip zstd`
  )
  const installed = run(`${scoopPath} scoop install ${quote(files.scoopManifest)}`).ok
  const shim = run(
    `${scoopPath} if (Get-Command adea -ErrorAction SilentlyContinue) { exit 0 } else { exit 1 }`
  ).ok
  const managerMarker = run(
    `${scoopPath} $dir = scoop prefix adea; if ((Get-Content -Raw (Join-Path $dir '.package-manager')) -eq 'scoop') { exit 0 } else { exit 1 }`
  ).ok
  const uninstalled =
    run(`${scoopPath} scoop uninstall adea`).ok &&
    run(
      `if (Test-Path -LiteralPath "$env:USERPROFILE\\scoop\\apps\\adea" -ErrorAction Stop) { exit 1 } else { exit 0 }`
    ).ok

  run(
    'winget --version; if ($LASTEXITCODE -ne 0) { Install-PackageProvider NuGet -Force | Out-Null; Install-Module Microsoft.WinGet.Client -Force -Scope AllUsers; Repair-WinGetPackageManager -AllUsers -Latest }'
  )
  run('winget settings --enable LocalManifestFiles')
  const undo = allowUnsignedInstallers(run)
  let winget: ReturnType<typeof observeWinget>
  try {
    winget = observeWinget(plan, files, previous, run)
  } finally {
    undo()
  }
  const signature = run(
    `$f = Join-Path $env:TEMP ${quote(plan.winget.name)}; Invoke-WebRequest -UseBasicParsing -Uri ${quote(`https://adea.dev/releases/adea/${plan.tag}/${plan.winget.name}`)} -OutFile $f; (Get-AuthenticodeSignature $f).Status`
  )
  const authenticode = signature.ok && signature.out === 'Valid'
  const setup = observeSetup(plan, previous, run)
  return {
    host,
    windows,
    scoop: { installed, shim, managerMarker, uninstalled },
    winget: { ...winget, authenticode },
    setup,
  }
}
