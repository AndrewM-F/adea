// The native half of the Windows package-channel qualification (adea#291): it drives the real Scoop
// and WinGet through PowerShell, so it only runs on Windows, where
// `windows-channel-qualification.ts run` loads it. What it saw is judged there.
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

import type { Observed, Plan, writePlan } from './windows-channel-qualification.ts'

const APP_ID = 'dev.adea.desktop'
const SETUP_MARKER = Buffer.from('ADEA-WIN-SETUP01')
const VALIDATE_EXIT_MARKER = 'ADEA_WINGET_VALIDATE_EXIT='
const VALIDATE_EXIT_SUFFIX =
  "; $adeaWinGetExit = $LASTEXITCODE; Write-Output ('ADEA_WINGET_VALIDATE_EXIT=' + $adeaWinGetExit); exit $adeaWinGetExit"

/** Recover the full native HRESULT from PowerShell, independently checking the process status. */
export function parseWingetValidationExit(stdout: string, status: number | null, stderr = '') {
  if (stderr.includes(VALIDATE_EXIT_MARKER)) return undefined
  const lines = stdout.replaceAll('\r\n', '\n').replace(/\n+$/, '').split('\n')
  const last = lines.pop()
  const match = /^ADEA_WINGET_VALIDATE_EXIT=(-?\d{1,10})$/.exec(last ?? '')
  if (!match || lines.some((line) => line.includes(VALIDATE_EXIT_MARKER))) return undefined
  const exitCode = Number(match[1])
  if (String(exitCode) !== match[1] || exitCode < -0x80000000 || exitCode > 0xffffffff)
    return undefined
  // Bun on Windows reports only the low byte; Node can report the full HRESULT.
  if (status !== (exitCode & 0xff) && status !== (exitCode | 0) && status !== exitCode >>> 0)
    return undefined
  return { exitCode, stdout: lines.join('\n') }
}

/** Runs a PowerShell script; its exit code and output, with a hard time limit. */
function ps(script: string, timeoutMs = 15 * 60_000) {
  const result = spawnSync(
    'powershell.exe',
    ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script],
    { encoding: 'utf8', timeout: timeoutMs }
  )
  const validation = script.endsWith(VALIDATE_EXIT_SUFFIX)
  const decoded =
    validation && !result.error
      ? parseWingetValidationExit(result.stdout ?? '', result.status, result.stderr ?? '')
      : undefined
  const stdout = decoded?.stdout ?? result.stdout ?? ''
  const out = [stdout, result.stderr].filter(Boolean).join('\n')
  console.log(`> ${script.split('\n')[0]}\n${out.trim()}`)
  if (validation) console.log(`WinGet validation exit: ${decoded?.exitCode ?? 'unavailable'}`)
  return {
    ok: result.status === 0 && !result.error && (!validation || decoded?.exitCode === 0),
    out: stdout.trim(),
    diagnostics: out.trim(),
    exitCode: decoded?.exitCode,
  }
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

export function wingetValidateCommand(manifestDir: string): string {
  return `winget validate --manifest ${quote(manifestDir)} --disable-interactivity${VALIDATE_EXIT_SUFFIX}`
}

// Microsoft WinGet returnCodes.md: APPINSTALLER_CLI_ERROR_MANIFEST_VALIDATION_WARNING.
const MANIFEST_VALIDATION_WARNING = 0x8a150028
const SCHEMA_1_12_HEADER_WARNING =
  /^Manifest Warning: The schema header URL does not match the expected pattern\. Value: # yaml-language-server: \$schema=https:\/\/aka\.ms\/winget-manifest\.(?:version|installer|defaultLocale)\.1\.12\.0\.schema\.json Line: 1, Column: \d+ File: .+\.yaml$/

/**
 * Accepts exit 0 from `winget validate`, or an older WinGet client (`< 1.12`, such as
 * windows-2025's v1.11.510) whose only warnings are the 1.12.0 schema header URL pattern mismatch.
 * Rejects any validation error or any other warning.
 */
export function wingetValidationAccepted(result: RunResult): boolean {
  if (result.ok) return true
  // powershell.exe normally collapses native nonzero exits to 1; the validation
  // command captures $LASTEXITCODE immediately and checks the transport status.
  // An unavailable or unrelated native exit status is not warning evidence.
  if (
    result.exitCode !== MANIFEST_VALIDATION_WARNING &&
    result.exitCode !== (MANIFEST_VALIDATION_WARNING | 0)
  )
    return false
  const lines = (result.diagnostics ?? result.out)
    .replaceAll('\r\n', '\n')
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
  const success = 'Manifest validation succeeded with warnings.'
  const warnings = lines.filter((line) => line !== success)
  return (
    lines.filter((line) => line === success).length === 1 &&
    warnings.length > 0 &&
    warnings.every((line) => SCHEMA_1_12_HEADER_WARNING.test(line))
  )
}

type RunResult = { ok: boolean; out: string; diagnostics?: string; exitCode?: number | undefined }
type Run = (script: string) => RunResult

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

// Confirm WinGet discovers the installed package and the bundle's version.json matches.
function discoverableAndReported(run: Run, want: string): boolean {
  const listed = run(
    `winget list --name Adea --exact --accept-source-agreements --disable-interactivity`
  )
  if (!listed.ok) return false
  const bundle = run(
    `$ErrorActionPreference = 'Stop'
     $v = (Get-Content -LiteralPath "${appRoot}\\app\\Resources\\version.json" -Raw | ConvertFrom-Json).version
     "$v"
     if ($v -ne '${want}') { exit 1 }`
  )
  return bundle.ok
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

// Start the installed GUI launcher on a dedicated loopback port, confirm the GUI window or
// renderer comes up while alive, verify zero competing updater downloads, then stop cleanly.
function launch(run: Run): boolean {
  return run(
    `$exe = Get-ChildItem -Path "${appRoot}\\app" -Recurse -Filter launcher.exe -ErrorAction SilentlyContinue | Select-Object -First 1
     if (-not $exe) { exit 1 }
     Get-Process | Where-Object { $_.Path -and $_.Path.StartsWith("${appRoot}") } | Stop-Process -Force -ErrorAction SilentlyContinue
     Start-Sleep -Seconds 2
     $port = Get-Random -Minimum 22000 -Maximum 32000
     $env:ADEA_SHELL_PORT = "$port"
     $p = Start-Process -FilePath $exe.FullName -PassThru -ErrorAction Stop
     $winTitle = ''
     $renderer = $false
     for ($i = 0; $i -lt 45; $i++) {
       Start-Sleep -Seconds 1
       if ($p.HasExited) { break }
       $procs = @(Get-Process | Where-Object { $_.Path -and $_.Path.StartsWith("${appRoot}\\app") })
       $vis = $procs | Where-Object { $_.MainWindowHandle -ne 0 } | Select-Object -First 1
       if ($vis) { $winTitle = $vis.MainWindowTitle }
       if (-not $renderer) {
         try {
           $resp = Invoke-WebRequest -UseBasicParsing -TimeoutSec 2 -Uri "http://127.0.0.1:$port/" -ErrorAction Stop
           if ($resp.Content -match '<html') { $renderer = $true }
         } catch {}
       }
       if ($winTitle -and $renderer) { break }
     }
     $alive = $null -ne $p -and $p.HasExited -eq $false
     $updWrites = @(Get-ChildItem -Path "${appRoot}" -Recurse -Force -ErrorAction SilentlyContinue | Where-Object { $_.Name -like '*.tar.zst' -or $_.Name -like 'update-stage*' -or $_.Name -like 'pending-update*' }).Count
     "GUI: alive=$alive windowTitle=$winTitle renderer=$renderer updaterWrites=$updWrites"
     Get-Process | Where-Object { $_.Path -and $_.Path.StartsWith("${appRoot}") } | Stop-Process -Force -ErrorAction SilentlyContinue
     if ($alive -and ($winTitle -or $renderer) -and $updWrites -eq 0) { exit 0 } else { exit 1 }`
  ).ok
}

/** Installs, validates, launches, upgrades and uninstalls the Setup.exe with WinGet. */
function observeWinget(
  plan: Pick<Plan, 'tag'>,
  files: ReturnType<typeof writePlan>,
  previous: (ReturnType<typeof writePlan> & { tag: string }) | undefined,
  run: Run
): Omit<Observed['winget'], 'authenticode'> {
  const want = plan.tag.slice(1)
  const validManifest = wingetValidationAccepted(run(wingetValidateCommand(files.wingetDir)))
  const fresh = validManifest && run(wingetCommand({ manifestDir: files.wingetDir })).ok
  const freshInstall = fresh && installedVersion(run) === want && discoverableAndReported(run, want)
  let managerOwnsUpdates = freshInstall && ownsUpdates(run)
  let launched = freshInstall && launch(run)
  let uninstall = wingetUninstall(run)
  let upgrade: boolean | null = null
  let profileRetained: boolean | null = null
  let upgradeUnattended = false
  if (previous && uninstall) {
    const prevValid = wingetValidationAccepted(run(wingetValidateCommand(previous.wingetDir)))
    const before = prevValid && run(wingetCommand({ manifestDir: previous.wingetDir })).ok
    const prevWant = previous.tag.slice(1)
    const fromExpectedVersion =
      before && installedVersion(run) === prevWant && discoverableAndReported(run, prevWant)
    const predecessorOwned = fromExpectedVersion && ownsUpdates(run)
    const seeded =
      predecessorOwned &&
      run(
        `Set-Content -LiteralPath "${appRoot}\\qualification-sentinel" -Value '${plan.tag}' -ErrorAction Stop`
      ).ok
    const after = seeded && run(wingetCommand({ manifestDir: files.wingetDir })).ok
    upgradeUnattended = before && after
    upgrade = after && installedVersion(run) === want && discoverableAndReported(run, want)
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

/**
 * Extracts the three verified .afsetup PE32+ members (inner Setup, metadata JSON, tar.zst) from a
 * standalone Setup.exe without modifying a single payload byte.
 */
export function extractStandalonePayload(
  exeBytes: Buffer,
  expectedArchiveSize: number,
  expectedArchiveSha256: string
): { setup: Buffer; metadata: Buffer; archive: Buffer } {
  const pe = exeBytes.readUInt32LE(60)
  const sectionCount = exeBytes.readUInt16LE(pe + 6)
  const optionalSize = exeBytes.readUInt16LE(pe + 20)
  const headers = pe + 24 + optionalSize
  let secOff = 0
  let secLen = 0
  for (let i = 0; i < sectionCount; i++) {
    const s = exeBytes.subarray(headers + i * 40, headers + (i + 1) * 40)
    if (s.subarray(0, 8).toString('utf8') === '.afsetup') {
      secLen = s.readUInt32LE(8)
      secOff = s.readUInt32LE(20)
      break
    }
  }
  if (!secOff || secLen <= SETUP_MARKER.length + expectedArchiveSize)
    throw new Error('Missing or truncated .afsetup PE section')
  const payload = exeBytes.subarray(secOff, secOff + secLen)
  if (!payload.subarray(0, SETUP_MARKER.length).equals(SETUP_MARKER))
    throw new Error('Unexpected .afsetup payload marker')
  const archiveStart = payload.length - expectedArchiveSize
  const archive = payload.subarray(archiveStart)
  const actualSha = createHash('sha256').update(archive).digest('hex')
  if (actualSha !== expectedArchiveSha256)
    throw new Error(`Extracted archive SHA-256 ${actualSha} != ${expectedArchiveSha256}`)
  const scanStart = Math.max(SETUP_MARKER.length, archiveStart - 1024)
  const openBrace = payload.subarray(scanStart, archiveStart).lastIndexOf(0x7b)
  if (openBrace === -1) throw new Error('Could not locate embedded Hutch metadata JSON')
  const metaStart = scanStart + openBrace
  const metadata = payload.subarray(metaStart, archiveStart)
  const parsed = JSON.parse(metadata.toString('utf8')) as { identifier?: string; name?: string }
  if (parsed.identifier !== APP_ID || parsed.name !== 'Adea')
    throw new Error('Embedded metadata does not match Adea stable identity')
  const setup = payload.subarray(SETUP_MARKER.length, metaStart)
  if (setup.length < 64 || setup.subarray(0, 2).toString('utf8') !== 'MZ')
    throw new Error('Embedded inner Setup is not a Windows PE executable')
  return { setup, metadata, archive }
}

export type FixtureUpgradeResult = {
  mode: 'isolated-fixture'
  baseTag: string
  reproVersion: string
  fixtureVersion: string
  reproducedOpenAppFailure: boolean
  reproObservation: ReturnType<typeof observeFixtureRepro>
  manifestValidated: boolean
  closedOpenAppUpgrade: boolean
  versionReported: boolean
  profileRetained: boolean
  managerOwnsUpdates: boolean
  launch: boolean
  uninstall: boolean
}

/**
 * The previously observed upgrade symptom was WinGet's exact installer exit code 1
 * while Adea remained open, but Setup provided no cause. A download/hash/schema fault,
 * another installer exit, or even this matching symptom cannot prove an open-app lock.
 */
export function observeFixtureRepro(result: RunResult | undefined, appStillOpen: boolean) {
  const installerExit1Reported =
    result?.ok === false &&
    /^\s*Installer failed with exit code:\s*1\s*$/im.test(result.diagnostics ?? result.out)
  const matchingPriorSymptom = installerExit1Reported && appStillOpen
  return {
    attempted: result !== undefined,
    installSucceeded: result?.ok === true,
    appStillOpen,
    installerExit1Reported,
    matchingPriorSymptom,
    cause: 'unclassified' as const,
    // No installer-specific causal evidence is available yet (adea#291).
    reproducedOpenAppFailure: false as const,
  }
}

function findMinGwGcc(): string {
  for (const candidate of [
    'gcc',
    'x86_64-w64-mingw32-gcc',
    'C:\\msys64\\mingw64\\bin\\gcc.exe',
    'C:\\ProgramData\\mingw64\\mingw64\\bin\\gcc.exe',
  ]) {
    const check = spawnSync(candidate, ['--version'], { encoding: 'utf8' })
    if (check.status === 0) return candidate
  }
  throw new Error('MinGW gcc is required on Windows to compile the fixture bootstrap')
}

function writeWingetManifestSet(
  dir: string,
  pkgVersion: string,
  installerUrl: string,
  installerSha256: string
) {
  mkdirSync(dir, { recursive: true })
  writeFileSync(
    join(dir, 'Adea.Adea.yaml'),
    `# yaml-language-server: $schema=https://aka.ms/winget-manifest.version.1.12.0.schema.json
PackageIdentifier: "Adea.Adea"
PackageVersion: "${pkgVersion}"
DefaultLocale: en-US
ManifestType: version
ManifestVersion: 1.12.0
`
  )
  writeFileSync(
    join(dir, 'Adea.Adea.installer.yaml'),
    `# yaml-language-server: $schema=https://aka.ms/winget-manifest.installer.1.12.0.schema.json
PackageIdentifier: "Adea.Adea"
PackageVersion: "${pkgVersion}"
InstallerType: exe
Scope: user
InstallerSwitches:
  Silent: "--package-manager=winget"
  SilentWithProgress: "--package-manager=winget"
UpgradeBehavior: install
Installers:
- Architecture: x64
  InstallerUrl: "${installerUrl}"
  InstallerSha256: ${installerSha256.toUpperCase()}
ManifestType: installer
ManifestVersion: 1.12.0
`
  )
  writeFileSync(
    join(dir, 'Adea.Adea.locale.en-US.yaml'),
    `# yaml-language-server: $schema=https://aka.ms/winget-manifest.defaultLocale.1.12.0.schema.json
PackageIdentifier: "Adea.Adea"
PackageVersion: "${pkgVersion}"
PackageLocale: en-US
Publisher: "Adea"
PublisherUrl: "https://adea.dev/"
PackageName: "Adea"
PackageUrl: "https://adea.dev/"
License: "Apache-2.0"
ShortDescription: "Desktop workspace for local coding agents"
ManifestType: defaultLocale
ManifestVersion: 1.12.0
`
  )
}

/**
 * Isolated before/after WinGet upgrade rehearsal when no older Stable release remains on GitHub.
 * Wraps the exact verified Setup.exe payload bytes with the current release-tools bootstrap
 * (which includes close_open_app), checks the previously observed WinGet installer failure
 * symptom via a real upgrade transition, and observes whether the updated bootstrap closes Adea
 * and completes the WinGet upgrade. Never writes to stable-catalog.v1 receipts or live manifests.
 */
export async function rehearseBootstrapUpgrade(
  plan: Pick<Plan, 'tag' | 'winget' | 'scoop'>,
  files: ReturnType<typeof writePlan>,
  run: Run = ps
): Promise<FixtureUpgradeResult> {
  const work = mkdtempSync(join(tmpdir(), 'adea-winget-fixture-'))
  let undo: (() => void) | undefined
  let server: ReturnType<typeof Bun.serve> | undefined
  let outcome: { result: FixtureUpgradeResult } | { error: unknown }
  try {
    undo = allowUnsignedInstallers(run)
    const baseUrl = `https://adea.dev/releases/adea/${plan.tag}/${plan.winget.name}`
    const setupFile = join(process.env.TEMP ?? work, plan.winget.name)
    if (!existsSync(setupFile)) {
      const dl = run(
        `$ErrorActionPreference = 'Stop'; Invoke-WebRequest -UseBasicParsing -Uri ${quote(baseUrl)} -OutFile ${quote(setupFile)}`
      )
      if (!dl.ok) throw new Error(`Could not download ${plan.winget.name}`)
    }
    const exeBytes = readFileSync(setupFile)
    const exeSha = createHash('sha256').update(exeBytes).digest('hex')
    if (exeSha !== plan.winget.sha256)
      throw new Error(`Downloaded ${plan.winget.name} SHA-256 mismatch`)
    const { setup, metadata, archive } = extractStandalonePayload(
      exeBytes,
      plan.scoop.size,
      plan.scoop.sha256
    )

    const repoRoot = dirname(dirname(import.meta.dir))
    const toolsMod = [
      join(repoRoot, 'apps/desktop/node_modules/@adea-ai/app-framework-release-tools/dist/cli.js'),
      join(repoRoot, 'node_modules/@adea-ai/app-framework-release-tools/dist/cli.js'),
    ].find((candidate) => existsSync(candidate))
    if (!toolsMod)
      throw new Error('Could not locate @adea-ai/app-framework-release-tools/dist/cli.js')
    const cliText = readFileSync(toolsMod, 'utf8')
    const match = /var windowsBootstrapSource = String\.raw`([\s\S]*?)`;/.exec(cliText)
    if (!match?.[1]) throw new Error('Could not read windowsBootstrapSource from release-tools')
    const bootstrapSource = match[1].replaceAll(
      '${WINDOWS_PACKAGE_MANAGER_SWITCH}',
      '--package-manager=winget'
    )

    writeFileSync(join(work, 'setup.bin'), setup)
    writeFileSync(join(work, 'metadata.bin'), metadata)
    writeFileSync(join(work, 'archive.bin'), archive)
    writeFileSync(
      join(work, 'app.h'),
      [
        '#define APP_NAME L"Adea"',
        `#define APP_ID L"${APP_ID}"`,
        `#define SETUP_SIZE ${setup.length}u`,
        `#define METADATA_SIZE ${metadata.length}u`,
        `#define ARCHIVE_SIZE ${archive.length}u`,
      ].join('\n') + '\n'
    )
    writeFileSync(join(work, 'bootstrap.c'), bootstrapSource)
    writeFileSync(
      join(work, 'payload.s'),
      [
        '.section .afsetup,"dr"',
        '.ascii "ADEA-WIN-SETUP01"',
        '.globl setup_bytes',
        'setup_bytes:',
        '.incbin "setup.bin"',
        '.globl metadata_bytes',
        'metadata_bytes:',
        '.incbin "metadata.bin"',
        '.globl archive_bytes',
        'archive_bytes:',
        '.incbin "archive.bin"',
      ].join('\n') + '\n'
    )

    const gcc = findMinGwGcc()
    const parts = plan.tag.slice(1).split('.')
    const majorMinor = parts.slice(0, 2).join('.')
    const patch = Number(parts[2])
    const reproVersion = `${majorMinor}.${patch + 1}`
    const fixtureVersion = `${majorMinor}.${patch + 2}`
    const fixtureExe = join(work, `Adea-v${fixtureVersion}-windows-x64-Setup.exe`)
    const compile = spawnSync(
      gcc,
      [
        '-O2',
        '-municode',
        '-Wl,--subsystem,windows',
        '-fno-ident',
        'bootstrap.c',
        'payload.s',
        '-lbcrypt',
        '-ladvapi32',
        '-luser32',
        '-o',
        fixtureExe,
      ],
      { cwd: work, encoding: 'utf8', timeout: 180_000 }
    )
    if (compile.status !== 0)
      throw new Error(`Fixture bootstrap compile failed: ${compile.stderr || compile.stdout}`)
    const fixtureBytes = readFileSync(fixtureExe)
    const fixtureSha = createHash('sha256').update(fixtureBytes).digest('hex').toUpperCase()

    server = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch() {
        return new Response(fixtureBytes, {
          headers: {
            'content-type': 'application/octet-stream',
            'content-length': String(fixtureBytes.length),
          },
        })
      },
    })
    const reproDir = join(work, 'repro-manifest')
    const fixtureDir = join(work, 'fixture-manifest')
    writeWingetManifestSet(reproDir, reproVersion, baseUrl, plan.winget.sha256)
    writeWingetManifestSet(
      fixtureDir,
      fixtureVersion,
      `http://127.0.0.1:${server.port}/Adea-v${fixtureVersion}-windows-x64-Setup.exe`,
      fixtureSha
    )

    const manifestValidated =
      wingetValidationAccepted(run(wingetValidateCommand(reproDir))) &&
      wingetValidationAccepted(run(wingetValidateCommand(fixtureDir)))
    // 1. Install verified base release (leaving its auto-launched Adea processes open).
    const baseOk = run(wingetCommand({ manifestDir: files.wingetDir })).ok
    const seeded =
      baseOk &&
      run(
        `Start-Sleep -Seconds 15
         $open = @(${appProcesses})
         $open | ForEach-Object { "$($_.Id) $($_.Path)" }
         if ($open.Count -eq 0) { exit 1 }
         Set-Content -LiteralPath "${appRoot}\\qualification-sentinel" -Value 'fixture-upgrade' -ErrorAction Stop`
      ).ok
    // 2. Observe the prior failure symptom with unmodified Setup.exe while Adea is open.
    const repro =
      seeded && manifestValidated ? run(wingetCommand({ manifestDir: reproDir })) : undefined
    const appStillOpen =
      repro !== undefined &&
      !repro.ok &&
      run(`if (@(${appProcesses}).Count -gt 0) { exit 0 } else { exit 1 }`).ok
    const reproObservation = observeFixtureRepro(repro, appStillOpen)
    // 3. Upgrade over the still-open Adea using the updated release-tools bootstrap (close_open_app).
    const closedOpenAppUpgrade =
      seeded && manifestValidated && run(wingetCommand({ manifestDir: fixtureDir })).ok
    const want = plan.tag.slice(1)
    const versionReported =
      closedOpenAppUpgrade && installedVersion(run) === want && discoverableAndReported(run, want)
    const managerOwnsUpdates = closedOpenAppUpgrade && ownsUpdates(run)
    const profileRetained =
      closedOpenAppUpgrade &&
      run(
        `$ErrorActionPreference = 'Stop'
         if ((Get-Content -LiteralPath "${appRoot}\\qualification-sentinel" -Raw).Trim() -eq 'fixture-upgrade') { exit 0 } else { exit 1 }`
      ).ok
    const launched = closedOpenAppUpgrade && launch(run)
    const uninstall = wingetUninstall(run)
    outcome = {
      result: {
        mode: 'isolated-fixture',
        baseTag: plan.tag,
        reproVersion,
        fixtureVersion,
        reproducedOpenAppFailure: reproObservation.reproducedOpenAppFailure,
        reproObservation,
        manifestValidated,
        closedOpenAppUpgrade,
        versionReported,
        profileRetained,
        managerOwnsUpdates,
        launch: launched,
        uninstall,
      },
    }
  } catch (error) {
    outcome = { error }
  }
  // A failed prerequisite or cleanup step must not strand the remaining resources.
  // Keep the original diagnostic error if the rehearsal was already failing.
  let cleanupFailure: { error: unknown } | undefined
  for (const cleanup of [
    () => server?.stop(true),
    () => undo?.(),
    () => rmSync(work, { recursive: true, force: true }),
  ]) {
    try {
      cleanup()
    } catch (error) {
      cleanupFailure ??= { error }
    }
  }
  if ('error' in outcome) {
    if (cleanupFailure)
      console.warn('Fixture cleanup also failed; preserving the original diagnostic error')
    throw outcome.error
  }
  if (cleanupFailure) throw cleanupFailure.error
  return outcome.result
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
