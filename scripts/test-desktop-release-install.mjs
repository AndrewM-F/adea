// CI-only native installer smoke. Importing this module performs no I/O or execution.
import { spawn, execFileSync } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import {
  cpSync,
  chmodSync,
  realpathSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  openSync,
  readSync,
  closeSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { basename, delimiter, dirname, isAbsolute, join, resolve, win32 } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { assertReleaseTarget } from '../apps/desktop/scripts/verify-release-target.mjs'
import { validateRendererEvidence } from './desktop-renderer-probe.mjs'

const releaseConfig = JSON.parse(
  readFileSync(new URL('../apps/desktop/release-config.json', import.meta.url), 'utf8')
)
/** The installer and app archive names apps/desktop/release-config.json gives a platform. */
export function installedAssets(tag, platform) {
  const assets = Object.hasOwn(releaseConfig.platforms, platform)
    ? releaseConfig.platforms[platform]
    : undefined
  if (!Array.isArray(assets) || assets.length !== 2)
    throw new Error('Unsupported installer platform')
  return assets.map((name) => name.replaceAll('{tag}', tag))
}

export function assertCiInstallerContext(env, platform, host, arch) {
  if (
    env.CI !== 'true' ||
    env.GITHUB_ACTIONS !== 'true' ||
    env.RUNNER_ENVIRONMENT !== 'github-hosted'
  )
    throw new Error('Installer execution requires a disposable GitHub-hosted CI runner')
  const expected = {
    'macos-arm64': 'darwin/arm64',
    'windows-x64': 'win32/x64',
    'linux-x64': 'linux/x64',
  }[platform]
  if (!expected || `${host}/${arch}` !== expected)
    throw new Error('Native installer test requires matching OS/architecture')
}
export function assertWindowsShortcutQualificationContext(env, platform, host, arch) {
  assertCiInstallerContext(env, platform, host, arch)
  if (
    platform !== 'windows-x64' ||
    env.GITHUB_EVENT_NAME !== 'push' ||
    env.GITHUB_REPOSITORY !== 'adea-ai/adea' ||
    env.GITHUB_REF !== 'refs/heads/fix/windows-shortcut-creation-20261027' ||
    env.PUBLISH_RELEASE !== 'false'
  )
    throw new Error('Windows shortcut qualification requires its exact non-publishing branch run')
}
export function assertWindowsShortcutQualificationEvidence(
  { markers, shortcutCount },
  installedVersion,
  expectedVersion
) {
  const found = new Set(markers)
  if (
    shortcutCount !== 2 ||
    !found.has('Created Windows shortcut:') ||
    !found.has('windows integration: complete') ||
    !found.has('Installation completed successfully!')
  )
    throw new Error('Installer did not complete both Windows shortcut operations')
  if (installedVersion !== expectedVersion) throw new Error('Installed native version mismatch')
  return {
    desktopShortcut: true,
    startMenuShortcut: true,
    shortcutCount,
  }
}
export function terminateWindowsInstallerTree(pid, env, invoke = execFileSync) {
  if (!Number.isSafeInteger(pid) || pid < 1 || !env.SystemRoot) return false
  try {
    invoke(
      win32.join(env.SystemRoot, 'System32', 'taskkill.exe'),
      ['/PID', String(pid), '/T', '/F'],
      {
        env,
        timeout: 5000,
        maxBuffer: 1024,
        stdio: ['ignore', 'ignore', 'ignore'],
        windowsHide: true,
      }
    )
    return true
  } catch {
    return false
  }
}
const closedWindowsChildren = new WeakSet()
const observedWindowsChildren = new WeakSet()
function observeWindowsChildClose(child) {
  if (!child || typeof child.once !== 'function' || observedWindowsChildren.has(child)) return
  observedWindowsChildren.add(child)
  child.once('close', () => closedWindowsChildren.add(child))
}
export function waitForWindowsChildClose(child, timeoutMilliseconds) {
  observeWindowsChildClose(child)
  if (closedWindowsChildren.has(child)) return Promise.resolve(true)
  return new Promise((resolveResult) => {
    let settled = false
    const finish = (closed) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolveResult(closed)
    }
    const timer = setTimeout(() => finish(false), timeoutMilliseconds)
    child.once('close', () => {
      closedWindowsChildren.add(child)
      finish(true)
    })
  })
}
export function readWindowsGuardedWorkerPid(contents, expectedNonce) {
  const match = /^([a-f0-9]{48})\n([1-9]\d*)\n$/.exec(contents)
  if (!match || match[1] !== expectedNonce) throw new Error('Guarded worker PID identity mismatch')
  const pid = Number(match[2])
  if (!Number.isSafeInteger(pid) || pid < 1 || String(pid) !== match[2])
    throw new Error('Guarded worker PID is invalid')
  return pid
}
export function terminateWindowsOwnedGuardedWorkerTree(
  child,
  expectedPid,
  env,
  invoke = execFileSync
) {
  if (
    !child ||
    !Number.isSafeInteger(expectedPid) ||
    expectedPid < 1 ||
    child.pid !== expectedPid ||
    !env.SystemRoot ||
    child.exitCode !== null ||
    child.signalCode !== null ||
    closedWindowsChildren.has(child)
  )
    return 'owned-process-unavailable'
  const executable = win32.join(env.SystemRoot, 'System32', 'taskkill.exe')
  try {
    invoke(executable, ['/PID', String(expectedPid), '/T', '/F'], {
      env,
      timeout: 5000,
      maxBuffer: 1024,
      encoding: 'utf8',
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'ignore'],
    })
    return 'stopped'
  } catch (error) {
    if (error?.code === 'ETIMEDOUT') return 'taskkill-timeout'
    if (error?.code === 'ENOENT') return 'taskkill-not-found'
    if (Number.isInteger(error?.status)) return 'taskkill-exit-failed'
    return 'taskkill-launch-failed'
  }
}
function lastWindowsGuardedWorkerCleanupPhase(output) {
  let phase = 'startup'
  for (const match of String(output ?? '').matchAll(
    /phase:(identity-query|identity-verified|taskkill-resolve|taskkill-start|taskkill-done|exit-wait|exit-wait-complete);/g
  ))
    phase = match[1]
  return phase
}
export function terminateWindowsGuardedWorker(pid, env, invoke = execFileSync) {
  if (
    !Number.isSafeInteger(pid) ||
    pid < 1 ||
    !env.SystemRoot ||
    !env.ADEA_RELEASE_WORKER_EXECUTABLE
  )
    return 'configuration-unavailable'
  const executable = win32.join(
    env.SystemRoot,
    'System32',
    'WindowsPowerShell',
    'v1.0',
    'powershell.exe'
  )
  const script = `$ErrorActionPreference = 'Stop'
function Write-CleanupPhase([string]$phase) { [Console]::Write("phase:$phase;"); [Console]::Out.Flush() }
$targetId = [int]$env:ADEA_RELEASE_WORKER_PID_TO_STOP
$expectedExecutable = [IO.Path]::GetFullPath($env:ADEA_RELEASE_WORKER_EXECUTABLE)
Write-CleanupPhase 'identity-query'
try { $worker = [Diagnostics.Process]::GetProcessById($targetId) } catch [ArgumentException] { [Console]::Write('result:absent;'); exit 0 } catch { [Console]::Write('result:process-query-failed;'); exit 0 }
try { $actualExecutable = [IO.Path]::GetFullPath([string]$worker.MainModule.FileName) } catch { [Console]::Write('result:process-query-failed;'); exit 0 }
if (-not [String]::Equals($actualExecutable, $expectedExecutable, [StringComparison]::OrdinalIgnoreCase)) { [Console]::Write('result:identity-mismatch;'); exit 0 }
Write-CleanupPhase 'identity-verified'
Write-CleanupPhase 'taskkill-resolve'
$taskkill = [IO.Path]::Combine($env:SystemRoot, 'System32\\taskkill.exe')
Write-CleanupPhase 'taskkill-start'
& $taskkill /PID $targetId /T /F 2>$null | Out-Null
Write-CleanupPhase 'taskkill-done'
Write-CleanupPhase 'exit-wait'
try {
  if ($worker.WaitForExit(5000)) { Write-CleanupPhase 'exit-wait-complete'; [Console]::Write('result:stopped;'); exit 0 }
} catch { [Console]::Write('result:process-query-failed;'); exit 0 }
[Console]::Write('result:timeout;')
exit 0`
  try {
    const result = invoke(executable, ['-NoProfile', '-NonInteractive', '-Command', script], {
      env: { ...env, ADEA_RELEASE_WORKER_PID_TO_STOP: String(pid) },
      // PowerShell startup and local process identity checks precede/verify the five-second wait.
      timeout: 15_000,
      maxBuffer: 1024,
      encoding: 'utf8',
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'ignore'],
    })
    const resultText = String(result ?? '').trim()
    for (const status of [
      'stopped',
      'absent',
      'identity-mismatch',
      'timeout',
      'process-query-failed',
    ])
      if (resultText === status || resultText.endsWith(`result:${status};`)) return status
    return 'powershell-result-unrecognized'
  } catch (error) {
    const phase = lastWindowsGuardedWorkerCleanupPhase(error?.stdout)
    if (error?.code === 'ETIMEDOUT') return `powershell-timeout:${phase}`
    if (error?.code === 'ENOENT') return 'powershell-not-found'
    if (Number.isInteger(error?.status)) return `powershell-exit-failed:${phase}`
    return `powershell-launch-failed:${phase}`
  }
}
async function cleanupWindowsShortcutProcessesCore(
  { child, nativeChild, env, installerEnv = env, nonce },
  adapters = {}
) {
  const {
    exists = existsSync,
    read = (path) => readFileSync(path, 'utf8'),
    killInstallerTree = terminateWindowsInstallerTree,
    killGuardedWorker = terminateWindowsGuardedWorker,
    killOwnedGuardedWorkerTree = terminateWindowsOwnedGuardedWorkerTree,
    waitForClose = waitForWindowsChildClose,
  } = adapters
  let installerTree = 'already-exited'
  let guardedWorker = 'not-running'
  let nativeAppCleanup
  if (child.exitCode === null && child.signalCode === null) {
    installerTree = killInstallerTree(child.pid, installerEnv) ? 'requested' : 'request-failed'
  }

  const ackPath = env.ADEA_RELEASE_WORKER_ACK
  const pidPath = env.ADEA_RELEASE_WORKER_PID
  const hasAck = ackPath && exists(ackPath)
  const hasPid = pidPath && exists(pidPath)
  if (hasAck && read(ackPath) !== `${nonce}\n`)
    return { confirmed: false, installerTree, guardedWorker: 'identity-mismatch' }
  if (hasAck && !hasPid) return { confirmed: false, installerTree, guardedWorker: 'pid-missing' }
  if (hasPid) {
    let pid
    try {
      pid = readWindowsGuardedWorkerPid(read(pidPath), nonce)
    } catch {
      return { confirmed: false, installerTree, guardedWorker: 'identity-mismatch' }
    }
    if (nativeChild?.pid === pid) {
      guardedWorker = killOwnedGuardedWorkerTree(nativeChild, pid, installerEnv)
      if (guardedWorker === 'stopped') nativeAppCleanup = 'stopped'
      if (guardedWorker === 'stopped' && !(await waitForClose(nativeChild, 5000)))
        return {
          confirmed: false,
          installerTree,
          guardedWorker: 'owned-child-close-unconfirmed',
          nativeAppCleanup: 'unconfirmed',
        }
    } else {
      guardedWorker = killGuardedWorker(pid, installerEnv)
    }
    if (guardedWorker !== 'stopped' && guardedWorker !== 'absent')
      return { confirmed: false, installerTree, guardedWorker }
  }
  if (!(await waitForClose(child, 5000)))
    return {
      confirmed: false,
      installerTree: installerTree === 'request-failed' ? 'request-failed' : 'unconfirmed',
      guardedWorker,
      nativeAppCleanup,
    }
  if (installerTree === 'request-failed') installerTree = 'already-exited'
  return { confirmed: true, installerTree, guardedWorker, nativeAppCleanup }
}
async function cleanupOwnedWindowsNativeChild(child, waitForClose) {
  if (!child) return { confirmed: true, status: 'not-running' }
  let status = 'already-exited'
  if (child.exitCode === null && child.signalCode === null) {
    try {
      status = child.kill() ? 'requested' : 'request-failed'
    } catch {
      status = 'request-failed'
    }
  }
  if (!(await waitForClose(child, 5000))) return { confirmed: false, status: 'unconfirmed' }
  return {
    confirmed: true,
    status: status === 'requested' ? 'stopped' : 'already-exited',
  }
}
export async function cleanupWindowsShortcutProcesses(
  { nativeChild, ...installer },
  adapters = {}
) {
  const cleanup = await cleanupWindowsShortcutProcessesCore({ ...installer, nativeChild }, adapters)
  if (!nativeChild) return cleanup
  const native = await cleanupOwnedWindowsNativeChild(
    nativeChild,
    adapters.waitForClose ?? waitForWindowsChildClose
  )
  return {
    ...cleanup,
    confirmed: cleanup.confirmed && native.confirmed,
    nativeAppCleanup: cleanup.nativeAppCleanup ?? native.status,
  }
}
export function shouldLaunchWindowsShortcutQualificationRuntime({
  childExitCode,
  installed,
  completed,
  successful,
  shortcutCount,
  workerStarted,
  runtimeStarted,
  elapsedMilliseconds,
}) {
  return (
    childExitCode === 0 &&
    installed &&
    completed &&
    successful &&
    shortcutCount === 2 &&
    !workerStarted &&
    !runtimeStarted &&
    elapsedMilliseconds >= 5000
  )
}
export function validateNativeIdentity(identity) {
  if (
    !/^v\d+\.\d+\.\d+(-dev\.\d+)?$/.test(identity.tag) ||
    !/^[a-f0-9]{40}$/.test(identity.sourceSha) ||
    !/^[a-f0-9]{40}$/.test(identity.workflowSha) ||
    !/^[1-9]\d*$/.test(identity.runId) ||
    !Number.isSafeInteger(identity.runAttempt) ||
    identity.runAttempt < 1
  )
    throw new Error('Missing exact native test identity')
}
function normalized(entries) {
  return entries.map((entry) => {
    const path = entry.replaceAll('\\', '/').replace(/^\.\//, '')
    if (path.startsWith('/') || /^[A-Za-z]:/.test(path) || path.split('/').includes('..'))
      throw new Error('Unsafe archive path')
    return path
  })
}
export function verifyInstallerEntries(platform, entries) {
  const names = normalized(entries)
  const required =
    platform === 'windows-x64'
      ? ['Adea-Setup.exe', '.installer/Adea-Setup.metadata.json', '.installer/Adea-Setup.tar.zst']
      : ['installer', 'README.txt']
  for (const path of required)
    if (!names.includes(path)) throw new Error(`Installer missing ${path}`)
}

// Git for Windows puts GNU tar first on PATH. It can read the payload's tar.zst,
// but not the outer Setup.zip. Windows ships a ZIP-capable libarchive bsdtar.
export function extractInstaller(platform, installer, incoming, env, runCommand = run) {
  let command = 'tar'
  if (platform === 'windows-x64') {
    const root = env.SystemRoot
    if (typeof root !== 'string' || !/^[A-Za-z]:[\\/]/.test(root))
      throw new Error('Missing absolute Windows system directory')
    command = win32.join(root, 'System32', 'tar.exe')
    if (!/^bsdtar\s/i.test(runCommand(command, ['--version']).trim()))
      throw new Error('Windows installer ZIP requires system bsdtar')
  }
  const entries = runCommand(command, ['-tf', installer]).trim().split(/\r?\n/)
  verifyInstallerEntries(platform, entries)
  runCommand(command, ['-xf', installer, '-C', incoming])
}
export function verifyPayloadEntries(platform, entries) {
  const names = normalized(entries)
  const mac = platform === 'macos-arm64'
  const root = mac ? 'Adea.app/Contents' : 'Adea'
  const bin = mac ? `${root}/MacOS` : `${root}/bin`
  const resources = `${root}/Resources`
  const suffix = platform === 'windows-x64' ? '.exe' : ''
  for (const path of [
    `${bin}/launcher${suffix}`,
    `${bin}/bun${suffix}`,
    `${resources}/version.json`,
    `${resources}/main.js`,
    `${resources}/app/bun/index.js`,
    `${resources}/build.json`,
    `${resources}/app/client/index.html`,
    `${resources}/app/client/adea-desktop-target.json`,
    `${resources}/app/herdr-core/herdr-core${suffix}`,
    `${resources}/app/herdr-core/herdr-core.json`,
  ]) {
    if (!names.includes(path)) throw new Error(`Payload missing ${path}`)
  }
  if (
    !names.some(
      (path) =>
        path.startsWith(`${resources}/app/managed-pi/managed-pi-`) && path.endsWith('.archive')
    )
  )
    throw new Error('Missing managed agent payload')
  const cef = mac
    ? /Chromium Embedded Framework$/
    : platform === 'windows-x64'
      ? /libcef\.dll$/i
      : /libcef\.so$/
  if (!names.some((path) => cef.test(path))) throw new Error('Missing platform CEF')
}
export function embeddedArchiveMatches(installer, archive) {
  const marker = Buffer.from('ELECTROBUN_ARCHIVE_V1')
  const index = installer.lastIndexOf(marker)
  return index >= 0 && installer.subarray(index + marker.length).equals(archive)
}

export function run(command, args, options = {}) {
  return execFileSync(command, args, {
    ...options,
    encoding: 'utf8',
    timeout: 120_000,
    maxBuffer: 64 * 1024 * 1024,
  })
}
export function extractPreflightRuntime(archive, directory, entry, runCommand = run) {
  // Node sets cwd using native Windows paths; GNU/MSYS tar's -C parser cannot
  // reliably resolve a native backslash path passed as a command argument.
  runCommand('tar', ['--zstd', '-xf', archive, '-C', '.', entry], { cwd: directory })
}
export function boundedHash(command, args, timeout = 120_000, maxBuffer = 64 * 1024 * 1024) {
  return createHash('sha256')
    .update(execFileSync(command, args, { timeout, maxBuffer }))
    .digest('hex')
}
export function isolatedInstallerEnv(parent, profile, host = process.platform) {
  const env = {}
  for (const key of [
    'PATH',
    'SystemRoot',
    'WINDIR',
    'COMSPEC',
    'PATHEXT',
    'TMP',
    'TEMP',
    'TMPDIR',
    'DISPLAY',
    'XAUTHORITY',
    'DBUS_SESSION_BUS_ADDRESS',
    'LANG',
    'LC_ALL',
  ]) {
    if (parent[key]) env[key] = parent[key]
  }
  return {
    ...env,
    CI: 'true',
    GITHUB_ACTIONS: 'true',
    RUNNER_ENVIRONMENT: 'github-hosted',
    HOME: profile,
    USERPROFILE: profile,
    LOCALAPPDATA: join(profile, 'LocalAppData'),
    XDG_DATA_HOME: join(profile, '.local/share'),
    ADEA_DATA_DIR: join(profile, 'adea-data'),
    // Only this fixed local-archive option is allowed, never inherited tar commands.
    ...(host === 'win32'
      ? {
          TAR_OPTIONS: '--force-local',
          ELECTROBUN_INSTALLER_UI_AUTOCLOSE: '1',
          ELECTROBUN_BOOTSTRAP_TRACE: '1',
        }
      : {}),
  }
}
export function macLaunchShim(profile, incoming, env) {
  const directory = join(profile, 'ci-launch-shim')
  mkdirSync(directory)
  const shim = join(directory, 'open')
  cpSync(fileURLToPath(new URL('./ci-macos-open-shim.sh', import.meta.url)), shim)
  chmodSync(shim, 0o700)
  const expected = join(realpathSync(incoming), 'Adea.app')
  return {
    ...env,
    PATH: directory + delimiter + (env.PATH ?? ''),
    // The pinned extractor otherwise waits for a human to dismiss its completion panel.
    ELECTROBUN_INSTALLER_UI_AUTOCLOSE: '1',
    ADEA_RELEASE_EXPECTED_APP: expected,
    ADEA_RELEASE_LAUNCH_RECORD: join(profile, 'extractor-open.record'),
    ADEA_RELEASE_LAUNCH_ERROR: join(profile, 'extractor-open.refused'),
  }
}
export function validateMacLaunchRequest(env) {
  if (existsSync(env.ADEA_RELEASE_LAUNCH_ERROR))
    throw new Error('Extractor launch request was refused')
  if (!existsSync(env.ADEA_RELEASE_LAUNCH_RECORD)) return false
  if (readFileSync(env.ADEA_RELEASE_LAUNCH_RECORD, 'utf8') !== env.ADEA_RELEASE_EXPECTED_APP + '\n')
    throw new Error('Extractor launch request identity mismatch')
  return true
}
export function archiveText(path, entry) {
  return run('tar', ['--zstd', '-xOf', path, entry])
}
function binary(path, platform) {
  if (!existsSync(path) || statSync(path).size < 4096)
    throw new Error('Empty or truncated installer executable')
  const bytes = readFileSync(path)
  if (platform === 'windows-x64') {
    const offset = bytes.length >= 64 ? bytes.readUInt32LE(60) : bytes.length
    if (
      bytes.subarray(0, 2).toString() !== 'MZ' ||
      offset + 6 > bytes.length ||
      bytes.subarray(offset, offset + 4).toString() !== 'PE\0\0' ||
      bytes.readUInt16LE(offset + 4) !== 0x8664
    )
      throw new Error('Installer is not Windows x64 PE')
  } else if (platform === 'linux-x64') {
    if (
      !bytes.subarray(0, 4).equals(Buffer.from([127, 69, 76, 70])) ||
      bytes[4] !== 2 ||
      bytes.readUInt16LE(18) !== 62
    )
      throw new Error('Installer is not Linux x64 ELF')
  } else if (bytes.readUInt32LE(0) !== 0xfeedfacf || bytes.readUInt32LE(4) !== 0x100000c)
    throw new Error('Installer is not macOS ARM64 Mach-O')
}
function digest(path) {
  return {
    name: basename(path),
    size: statSync(path).size,
    digest: `sha256:${createHash('sha256').update(readFileSync(path)).digest('hex')}`,
  }
}
export function installerDelay(ms) {
  return new Promise((done) => setTimeout(done, ms))
}

// A bounded, CI-only process observation. No process names, paths, command
// lines or identifiers are logged; the result never changes qualification.
export function windowsInstallerChildStatus(pid, env, invoke = execFileSync) {
  if (!Number.isSafeInteger(pid) || pid < 1 || !env.SystemRoot) return 'unavailable'
  const executable = win32.join(
    env.SystemRoot,
    'System32',
    'WindowsPowerShell',
    'v1.0',
    'powershell.exe'
  )
  const script = `$p=Get-CimInstance Win32_Process -Filter 'ParentProcessId = ${pid}' -ErrorAction Stop; if (@($p | Where-Object { $_.Name -ieq 'powershell.exe' }).Count -gt 0) { 'present' } else { 'absent' }`
  try {
    const value = invoke(executable, ['-NoProfile', '-NonInteractive', '-Command', script], {
      env,
      timeout: 3000,
      maxBuffer: 1024,
      encoding: 'utf8',
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim()
    return value === 'present' || value === 'absent' ? value : 'unavailable'
  } catch {
    return 'unavailable'
  }
}
export function prepareCiPreload(incoming, host = process.platform) {
  const directory = join(incoming, '.adea-ci')
  const path = join(directory, 'desktop-renderer-preload.mjs')
  // Bun splits BUN_OPTIONS on whitespace and older builds reject file: URLs.
  if (!(host === 'win32' ? win32.isAbsolute(path) : isAbsolute(path)) || /\s/.test(path))
    throw new Error('Cannot represent preload path safely in BUN_OPTIONS')
  // Fail if an installer archive already supplied this path; never overwrite it.
  mkdirSync(directory)
  for (const name of [
    'desktop-renderer-preload.mjs',
    'desktop-renderer-worker.mjs',
    'desktop-worker-guard.mjs',
    'desktop-renderer-probe.mjs',
  ])
    cpSync(fileURLToPath(new URL(`./${name}`, import.meta.url)), join(directory, name))
  return `--preload=${path}`
}
export function preflightWorkerGuard(runtime, profile, env, cwd) {
  const nonce = randomBytes(24).toString('hex')
  const fixtureEnv = {
    ...env,
    ADEA_RELEASE_RENDERER_NONCE: nonce,
    ADEA_RELEASE_RENDERER_OUTPUT: join(profile, 'preflight-proof'),
    ADEA_RELEASE_TRACE: join(profile, 'preflight.trace'),
    ADEA_RELEASE_WORKER_ENTRY: fileURLToPath(
      new URL('./desktop-worker-preflight-entry.mjs', import.meta.url)
    ),
    ADEA_RELEASE_WORKER_ACK: join(profile, 'preflight.ack'),
    ADEA_RELEASE_WORKER_PID: join(profile, 'preflight.pid'),
    ADEA_RELEASE_WORKER_PERMIT: join(profile, 'preflight.permit'),
  }
  const output = execFileSync(
    runtime,
    [fileURLToPath(new URL('./desktop-worker-preflight.mjs', import.meta.url))],
    {
      env: fixtureEnv,
      cwd,
      encoding: 'utf8',
      timeout: 15_000,
      maxBuffer: 65536,
    }
  )
  if (!output.includes('worker guard preflight passed'))
    throw new Error('Worker guard preflight failed')
}
export function captureNativeOutput(child, log, limit = 32 * 1024) {
  let remaining = limit
  for (const [name, stream] of [
    ['stdout', child.stdout],
    ['stderr', child.stderr],
  ]) {
    stream.on('data', (chunk) => {
      const text = String(chunk).slice(0, remaining)
      remaining -= text.length
      if (text) log.push(`\n[native ${name}] ${text}`)
    })
  }
}
// Retain only fixed, source-derived markers, never arbitrary installer output.
export function captureSafeProcessOutput(child, label, log, limit = 64 * 1024) {
  let remaining = limit
  const markers = [
    'Preparing installation...',
    'Decompressing application...',
    'Extracting application files...',
    'Installing application files...',
    'Creating shortcuts and integration...',
    'Installation completed successfully.',
    'Installation completed successfully!',
    'Installation failed.',
    'windows integration: validate identity',
    'windows integration: validate root identity',
    'windows integration: resolve managed paths',
    'windows integration: validate app path',
    'windows integration: acquire lock',
    'windows integration: open channel root',
    'windows integration: attest bundled manager',
    'windows integration: validate launcher',
    'windows integration: resolve shell folders',
    'windows integration: create shell folders',
    'windows integration: copy manager',
    'windows integration: remove prior shortcuts',
    'windows integration: write manifest',
    'windows integration: write shortcuts',
    'Created Windows shortcut:',
    'Windows shortcut helper termination could not be confirmed',
    'windows integration: register uninstall entry',
    'windows integration: complete',
    'AccessDenied',
    'PermissionDenied',
    'FileBusy',
    'MissingInstallerArchive',
    'preload not found',
    'Module not found',
    'Unexpected Electrobun worker',
    'Worker guard preload did not run',
  ]
  const found = new Set()
  const shortcutMarker = 'Created Windows shortcut:'
  let shortcutCount = 0
  const overlap = Math.max(...markers.map((marker) => marker.length)) - 1
  for (const stream of [child.stdout, child.stderr]) {
    let tail = ''
    stream.on('data', (chunk) => {
      const data = Buffer.from(chunk)
      remaining -= Math.min(remaining, data.length)
      const text = tail + data.toString('utf8')
      for (const marker of markers) if (text.includes(marker)) found.add(marker)
      let offset = 0
      while (shortcutCount < 3) {
        const index = text.indexOf(shortcutMarker, offset)
        if (index < 0) break
        if (index + shortcutMarker.length > tail.length) shortcutCount++
        offset = index + shortcutMarker.length
      }
      tail = text.slice(-overlap)
    })
  }
  const flush = () => {
    log.push(
      `\n${label} output: markers=${JSON.stringify(markers.filter((marker) => found.has(marker)))}, shortcutCount=${shortcutCount}, limitReached=${remaining === 0}\n`
    )
  }
  flush.summary = () => ({
    markers: markers.filter((marker) => found.has(marker)),
    shortcutCount,
    limitReached: remaining === 0,
  })
  return flush
}
export function readBoundedTrace(path) {
  const fd = openSync(path, 'r')
  try {
    const buffer = Buffer.alloc(32768)
    return buffer.subarray(0, readSync(fd, buffer, 0, buffer.length, 0)).toString('utf8')
  } finally {
    closeSync(fd)
  }
}
export function finalizeSmoke(
  { tracePath, logPath, log, state, child, nativeChild, flushes = [] },
  adapters = {}
) {
  const { exists = existsSync, read = readBoundedTrace, write = writeFileSync } = adapters
  try {
    for (const flush of flushes) {
      try {
        flush()
      } catch {
        // Diagnostics cannot mask the smoke result or prevent owned-child cleanup.
      }
    }
    try {
      if (exists(tracePath)) {
        const allowed = new Set([
          'guard-installed',
          'entry-permitted',
          'serve-other',
          'serve-enter',
          'serve-return',
          'first-request',
          'target-request',
          'document-request',
          'script-request',
          'bridge-request',
          'handshake-request',
          'bootstrap-request',
          'renderer-script-visible',
          'renderer-script-hidden',
          'dom-content-loaded',
          'module-script-loaded',
          'module-script-failed',
          'early-observer-installed',
          'probe-request',
          'probe-request-rejected',
          'probe-path-mismatch',
          'probe-method-mismatch',
          'probe-origin-mismatch',
          'probe-origin-absent',
          'probe-origin-absent-same-origin',
          'probe-origin-null',
          'probe-origin-other',
          'probe-host-mismatch',
          'probe-referrer-absent',
          'probe-referrer-root',
          'probe-referrer-other',
          'probe-fetch-site-absent',
          'probe-fetch-site-same-origin',
          'probe-fetch-site-other',
          'probe-guard-missing',
          'probe-bootstrap-missing',
          'probe-unexpected-activity',
          'probe-evidence-invalid',
          'probe-write-failed',
          'probe-body-invalid',
          'probe-accepted',
        ])
        const safe = read(tracePath)
          .split(/\r?\n/)
          .filter((line) => allowed.has(line))
        log.push(`\nworker stages:\n${safe.join('\n')}\n`)
      }
    } catch {
      log.push('\nworker stages: unavailable\n')
    }
    try {
      log.push(state())
    } catch {
      log.push('\nsmoke state: unavailable\n')
    }
  } finally {
    try {
      child.kill()
    } catch {
      /* best-effort owned child cleanup */
    }
    try {
      nativeChild?.kill()
    } catch {
      /* still attempt the other cleanup */
    }
    try {
      write(logPath, log.join(''))
    } catch {
      /* diagnostics cannot mask the smoke result */
    }
  }
}
const defaultAdapters = {
  run,
  archiveText,
  boundedHash,
  preflightWorkerGuard,
  spawn,
  fetch: globalThis.fetch,
  delay: installerDelay,
  now: () => Date.now(),
  tempRoot: tmpdir,
  cleanupWindowsShortcutProcesses,
  prepareCiPreload,
  reportPhase: (phase) => console.error(`Installer smoke phase: ${phase}`),
}
export async function runInstallerSmoke({
  argv = process.argv,
  processEnv = process.env,
  host = process.platform,
  arch = process.arch,
  adapters = {},
} = {}) {
  const {
    run: runCommand,
    archiveText: readArchiveText,
    boundedHash: hashArchiveMember,
    preflightWorkerGuard: runWorkerPreflight,
    spawn: spawnChild,
    fetch,
    delay,
    now,
    tempRoot,
    cleanupWindowsShortcutProcesses: cleanupShortcuts,
    prepareCiPreload: preparePreload,
    reportPhase,
  } = { ...defaultAdapters, ...adapters }
  const [platform, installerArg, archiveArg, outArg] = argv.slice(2)
  const shortcutQualification = processEnv.ADEA_WINDOWS_SHORTCUT_QUALIFICATION === 'true'
  if (shortcutQualification)
    assertWindowsShortcutQualificationContext(processEnv, platform, host, arch)
  else assertCiInstallerContext(processEnv, platform, host, arch)
  const identity = {
    tag: processEnv.RELEASE_TAG,
    sourceSha: processEnv.SOURCE_SHA,
    workflowSha: processEnv.WORKFLOW_SHA,
    runId: processEnv.GITHUB_RUN_ID,
    runAttempt: Number(processEnv.GITHUB_RUN_ATTEMPT),
  }
  validateNativeIdentity(identity)
  const installer = resolve(installerArg),
    archive = resolve(archiveArg),
    out = resolve(outArg)
  const expected = installedAssets(identity.tag, platform)
  if (basename(installer) !== expected[0] || basename(archive) !== expected[1])
    throw new Error('Installer input names do not match release identity')
  reportPhase('payload-validation')
  const before = [installer, archive].map(digest)
  verifyPayloadEntries(
    platform,
    runCommand('tar', ['--zstd', '-tf', archive]).trim().split(/\r?\n/)
  )
  const resources = platform === 'macos-arm64' ? 'Adea.app/Contents/Resources' : 'Adea/Resources'
  const version = JSON.parse(readArchiveText(archive, `${resources}/version.json`)).version
  if (version !== identity.tag.slice(1)) throw new Error('Payload native version mismatch')
  const buildText = readArchiveText(archive, `${resources}/build.json`)
  if (JSON.parse(buildText).mainProcess !== 'bun')
    throw new Error('Payload must select bundled Bun')
  const buildDigest = createHash('sha256').update(buildText).digest('hex')
  const recordedTarget = assertReleaseTarget(
    readArchiveText(archive, `${resources}/app/client/adea-desktop-target.json`)
  )
  reportPhase('payload-member-hashes')
  const installedMainDigest = hashArchiveMember('tar', [
    '--zstd',
    '-xOf',
    archive,
    `${resources}/main.js`,
  ])
  const installedWorkerDigest = hashArchiveMember('tar', [
    '--zstd',
    '-xOf',
    archive,
    `${resources}/app/bun/index.js`,
  ])
  const launcherEntry =
    platform === 'macos-arm64'
      ? 'Adea.app/Contents/MacOS/launcher'
      : `Adea/bin/launcher${platform === 'windows-x64' ? '.exe' : ''}`
  const installedLauncherDigest = hashArchiveMember('tar', [
    '--zstd',
    '-xOf',
    archive,
    launcherEntry,
  ])
  reportPhase('disposable-profile')
  const profile = mkdtempSync(join(tempRoot(), 'adea-installer-'))
  const incoming = join(profile, 'incoming')
  mkdirSync(incoming)
  const env = isolatedInstallerEnv(processEnv, profile, host)
  mkdirSync(env.LOCALAPPDATA, { recursive: true })
  mkdirSync(env.XDG_DATA_HOME, { recursive: true })
  const socket = createServer()
  await new Promise((done) => socket.listen(0, '127.0.0.1', done))
  env.ADEA_SHELL_PORT = String(socket.address().port)
  await new Promise((done) => socket.close(done))
  env.ADEA_RELEASE_RENDERER_NONCE = randomBytes(24).toString('hex')
  env.ADEA_RELEASE_RENDERER_OUTPUT = join(profile, 'renderer-ready.json')
  env.ADEA_RELEASE_TRACE = join(profile, 'worker-startup.trace')
  let executable
  let installed
  let installerEnv = env
  if (platform === 'macos-arm64') {
    installerEnv = macLaunchShim(profile, incoming, env)
    const mount = join(profile, 'mount')
    mkdirSync(mount)
    runCommand('hdiutil', ['attach', '-readonly', '-nobrowse', '-mountpoint', mount, installer])
    try {
      cpSync(join(mount, 'Adea.app'), join(incoming, 'Adea.app'), { recursive: true })
    } finally {
      runCommand('hdiutil', ['detach', mount])
    }
    const app = join(incoming, 'Adea.app')
    const embedded = readdirSync(join(app, 'Contents/Resources')).filter((name) =>
      name.endsWith('.tar.zst')
    )
    if (
      embedded.length !== 1 ||
      !readFileSync(join(app, 'Contents/Resources', embedded[0])).equals(readFileSync(archive))
    )
      throw new Error('DMG installer payload differs from published archive')
    const launcher = runCommand('/usr/libexec/PlistBuddy', [
      '-c',
      'Print :CFBundleExecutable',
      join(app, 'Contents/Info.plist'),
    ]).trim()
    if (launcher !== basename(launcher)) throw new Error('Unsafe bundle executable')
    executable = realpathSync(join(app, 'Contents/MacOS', launcher))
    installed = join(realpathSync(app), 'Contents/Resources')
  } else {
    extractInstaller(platform, installer, incoming, processEnv, runCommand)
    executable = join(incoming, platform === 'windows-x64' ? 'Adea-Setup.exe' : 'installer')
    const embedded =
      platform === 'windows-x64'
        ? readFileSync(join(incoming, '.installer/Adea-Setup.tar.zst')).equals(
            readFileSync(archive)
          )
        : embeddedArchiveMatches(readFileSync(executable), readFileSync(archive))
    if (!embedded) throw new Error('Installer uses different bytes than the published archive')
    installed = join(
      platform === 'windows-x64' ? env.LOCALAPPDATA : env.XDG_DATA_HOME,
      'dev.adea.desktop/stable/app/Resources'
    )
  }
  env.BUN_OPTIONS = preparePreload(incoming, host)
  installerEnv.BUN_OPTIONS = env.BUN_OPTIONS
  const installedLauncher =
    platform === 'macos-arm64'
      ? executable
      : join(installed, '..', 'bin', platform === 'windows-x64' ? 'launcher.exe' : 'launcher')
  const installedRuntime = join(
    dirname(installedLauncher),
    platform === 'windows-x64' ? 'bun.exe' : 'bun'
  )
  env.ADEA_RELEASE_WORKER_ENTRY = join(installed, 'app/bun/index.js')
  env.ADEA_RELEASE_WORKER_ACK = join(profile, 'worker-guard.ack')
  env.ADEA_RELEASE_WORKER_PERMIT = join(profile, 'worker-guard.permit')
  // Track the auto-launched worker even when the installer exits before full
  // renderer qualification. Its inherited pipes otherwise keep this harness alive.
  if (platform === 'windows-x64') {
    env.ADEA_RELEASE_WORKER_PID = join(profile, 'worker-guard.pid')
    env.ADEA_RELEASE_WORKER_EXECUTABLE = installedRuntime
  }
  // Prove the actual packaged runtime honors the preload before an installer can auto-launch.
  const runtimeEntry =
    platform === 'macos-arm64'
      ? 'Adea.app/Contents/MacOS/bun'
      : `Adea/bin/bun${platform === 'windows-x64' ? '.exe' : ''}`
  // The bundled Bun binary can exceed the ordinary 64 MiB member bound.
  const runtimeDigest = hashArchiveMember(
    'tar',
    ['--zstd', '-xOf', archive, runtimeEntry],
    120_000,
    256 * 1024 * 1024
  )
  const preflightDir = join(profile, 'runtime-preflight')
  mkdirSync(preflightDir)
  reportPhase('runtime-extraction')
  extractPreflightRuntime(archive, preflightDir, runtimeEntry, runCommand)
  const runtime = join(preflightDir, runtimeEntry)
  if (createHash('sha256').update(readFileSync(runtime)).digest('hex') !== runtimeDigest)
    throw new Error('Preflight runtime differs from published archive')
  reportPhase('worker-preflight')
  runWorkerPreflight(runtime, preflightDir, env, incoming)
  // macOS uses a separate shim environment; its installer cannot launch the app.
  binary(executable, platform)
  const log = []
  reportPhase('installer-launch')
  const child = spawnChild(executable, [], {
    cwd: incoming,
    env: installerEnv,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  observeWindowsChildClose(child)
  child.on('error', () => log.push('\ninstaller process error\n'))
  const installerOutput = captureSafeProcessOutput(child, 'installer', log)
  let nativeOutput
  let nativeChild
  let installedObserved = false
  let installedAt
  let runtimeVerified = false
  let lastProbeError = 'not attempted'
  let shortcutCleanup = 'not-required'
  let installerTreeCleanup = 'not-required'
  let guardedWorkerCleanup = 'not-required'
  let nativeChildCleanup = 'not-required'
  let profileCleanup = 'not-required'
  let guardedWorkerPid
  let smokeError
  try {
    await (async () => {
      if (shortcutQualification) {
        const deadline = now() + 120_000
        let installedVersion
        while (now() < deadline) {
          if (child.exitCode !== null && child.exitCode !== 0)
            throw new Error('Installer exited unsuccessfully')
          if (
            existsSync(join(installed, 'version.json')) &&
            existsSync(join(installed, 'app/client/index.html')) &&
            existsSync(join(installed, 'main.js')) &&
            existsSync(join(installed, 'build.json')) &&
            existsSync(env.ADEA_RELEASE_WORKER_ENTRY) &&
            existsSync(installedRuntime) &&
            existsSync(installedLauncher)
          ) {
            installedObserved = true
            installedAt ??= now()
            installedVersion = JSON.parse(
              readFileSync(join(installed, 'version.json'), 'utf8')
            ).version
            if (installedVersion !== version) throw new Error('Installed native version mismatch')
            const installedMatches =
              createHash('sha256')
                .update(readFileSync(join(installed, 'main.js')))
                .digest('hex') === installedMainDigest &&
              createHash('sha256')
                .update(readFileSync(join(installed, 'build.json')))
                .digest('hex') === buildDigest &&
              createHash('sha256')
                .update(readFileSync(env.ADEA_RELEASE_WORKER_ENTRY))
                .digest('hex') === installedWorkerDigest &&
              createHash('sha256').update(readFileSync(installedLauncher)).digest('hex') ===
                installedLauncherDigest &&
              createHash('sha256').update(readFileSync(installedRuntime)).digest('hex') ===
                runtimeDigest
            if (!installedMatches)
              throw new Error('Installer wrapper is not installed payload evidence')
          }
          if (existsSync(env.ADEA_RELEASE_WORKER_ACK)) {
            if (
              readFileSync(env.ADEA_RELEASE_WORKER_ACK, 'utf8') !==
              env.ADEA_RELEASE_RENDERER_NONCE + '\n'
            )
              throw new Error('Worker guard acknowledgement mismatch')
            if (existsSync(env.ADEA_RELEASE_WORKER_PERMIT))
              throw new Error('Shortcut qualification must not release the installed app worker')
            guardedWorkerPid = readWindowsGuardedWorkerPid(
              readFileSync(env.ADEA_RELEASE_WORKER_PID, 'utf8'),
              env.ADEA_RELEASE_RENDERER_NONCE
            )
            if (nativeChild && guardedWorkerPid !== nativeChild.pid)
              throw new Error('Worker guard PID differs from the launched runtime')
          }
          const summary = installerOutput.summary()
          const completed = summary.markers.includes('windows integration: complete')
          const successful = summary.markers.includes('Installation completed successfully!')
          const workerStarted =
            existsSync(env.ADEA_RELEASE_WORKER_ACK) || existsSync(env.ADEA_RELEASE_WORKER_PID)
          if (
            shortcutQualification &&
            shouldLaunchWindowsShortcutQualificationRuntime({
              childExitCode: child.exitCode,
              installed: installedObserved,
              completed,
              successful,
              shortcutCount: summary.shortcutCount,
              workerStarted,
              runtimeStarted: nativeChild !== undefined,
              elapsedMilliseconds: installedAt === undefined ? 0 : now() - installedAt,
            })
          ) {
            nativeChild = spawnChild(installedRuntime, [join(installed, 'main.js')], {
              cwd: incoming,
              env,
              stdio: ['ignore', 'pipe', 'pipe'],
            })
            observeWindowsChildClose(nativeChild)
            nativeOutput = captureSafeProcessOutput(nativeChild, 'native', log)
            nativeChild.on('error', () => log.push('\nnative process error\n'))
          }
          if (
            installedObserved &&
            completed &&
            successful &&
            summary.shortcutCount === 2 &&
            child.exitCode === 0 &&
            existsSync(env.ADEA_RELEASE_WORKER_ACK)
          ) {
            const shortcutEvidence = assertWindowsShortcutQualificationEvidence(
              summary,
              installedVersion,
              version
            )
            if (JSON.stringify([installer, archive].map(digest)) !== JSON.stringify(before))
              throw new Error('Tested artifacts changed during installation')
            const cleanup = await cleanupShortcuts({
              child,
              nativeChild,
              env,
              installerEnv,
              nonce: env.ADEA_RELEASE_RENDERER_NONCE,
            })
            installerTreeCleanup = cleanup.installerTree
            guardedWorkerCleanup = cleanup.guardedWorker
            nativeChildCleanup = cleanup.nativeAppCleanup ?? 'not-running'
            if (!cleanup.confirmed) {
              shortcutCleanup = 'unconfirmed'
              throw new Error('Could not confirm bounded installer and app-worker cleanup')
            }
            shortcutCleanup = 'confirmed'
            if (existsSync(env.ADEA_RELEASE_WORKER_PERMIT))
              throw new Error('Shortcut qualification unexpectedly released the app worker')
            const assets = [installer, archive].map(digest)
            writeFileSync(
              out,
              JSON.stringify(
                {
                  schema: 1,
                  ...identity,
                  platform,
                  installed: true,
                  ...shortcutEvidence,
                  assets,
                  scope:
                    'native Windows installer completed its integration stage and created both shortcuts with the app worker held at the CI guard; app launch and renderer qualification are not claimed',
                },
                null,
                2
              ) + '\n'
            )
            return
          }
          if (
            nativeChild?.exitCode !== null &&
            nativeChild?.exitCode !== undefined &&
            !workerStarted
          )
            throw new Error('Installed runtime exited before worker guard acknowledgement')
          if (child.exitCode !== null && child.exitCode !== 0)
            throw new Error('Installer exited unsuccessfully')
          if (
            child.exitCode === 0 &&
            (!installedObserved || !completed || !successful || summary.shortcutCount !== 2)
          )
            throw new Error('Installer exited before shortcut qualification completed')
          await delay(500)
        }
        throw new Error('Windows shortcut qualification exceeded its two-minute bound')
      }
      reportPhase('native-renderer-wait')
      const deadline = now() + 120_000
      let launched = false
      let rendererEvidence
      while (now() < deadline) {
        const macLaunchRecorded =
          platform !== 'macos-arm64' || validateMacLaunchRequest(installerEnv)
        if (child.exitCode !== null && child.exitCode !== 0)
          throw new Error('Installer exited unsuccessfully')
        if (
          (child.exitCode === 0 ||
            (platform !== 'macos-arm64' && existsSync(env.ADEA_RELEASE_WORKER_ACK))) &&
          existsSync(join(installed, 'version.json')) &&
          existsSync(join(installed, 'app/client/index.html')) &&
          existsSync(join(installed, 'main.js')) &&
          existsSync(join(installed, 'build.json')) &&
          existsSync(env.ADEA_RELEASE_WORKER_ENTRY) &&
          existsSync(installedRuntime) &&
          existsSync(installedLauncher)
        ) {
          installedObserved = true
          const installedVersion = JSON.parse(
            readFileSync(join(installed, 'version.json'), 'utf8')
          ).version
          if (installedVersion !== version) throw new Error('Installed native version mismatch')
          if (
            createHash('sha256')
              .update(readFileSync(join(installed, 'main.js')))
              .digest('hex') !== installedMainDigest ||
            createHash('sha256')
              .update(readFileSync(join(installed, 'build.json')))
              .digest('hex') !== buildDigest ||
            createHash('sha256')
              .update(readFileSync(env.ADEA_RELEASE_WORKER_ENTRY))
              .digest('hex') !== installedWorkerDigest ||
            createHash('sha256').update(readFileSync(installedLauncher)).digest('hex') !==
              installedLauncherDigest
          )
            throw new Error('Installer wrapper is not installed payload evidence')
          const grantPending =
            existsSync(env.ADEA_RELEASE_WORKER_ACK) && !existsSync(env.ADEA_RELEASE_WORKER_PERMIT)
          if (!runtimeVerified || grantPending) {
            if (
              createHash('sha256').update(readFileSync(installedRuntime)).digest('hex') !==
              runtimeDigest
            )
              throw new Error('Installed runtime differs from published archive')
            runtimeVerified = true
          }
          installedAt ??= now()
          if (
            !nativeChild &&
            !existsSync(env.ADEA_RELEASE_WORKER_ACK) &&
            !existsSync(env.ADEA_RELEASE_RENDERER_OUTPUT) &&
            (platform === 'macos-arm64'
              ? child.exitCode === 0 && macLaunchRecorded
              : now() - installedAt > 5000)
          ) {
            // Launch the actual installed binary with deterministic CI environment if OS auto-launch did not carry it.
            nativeChild = spawnChild(installedLauncher, [], {
              cwd: incoming,
              env,
              stdio: ['ignore', 'pipe', 'pipe'],
            })
            nativeOutput = captureSafeProcessOutput(nativeChild, 'native', log)
            nativeChild.on('error', () => log.push('\nnative process error\n'))
          }
          if (child.exitCode !== null && child.exitCode !== 0)
            throw new Error('Installer exited unsuccessfully')
          if (existsSync(env.ADEA_RELEASE_WORKER_ACK)) {
            if (
              readFileSync(env.ADEA_RELEASE_WORKER_ACK, 'utf8') !==
              env.ADEA_RELEASE_RENDERER_NONCE + '\n'
            )
              throw new Error('Worker guard acknowledgement mismatch')
            if (!existsSync(env.ADEA_RELEASE_WORKER_PERMIT))
              writeFileSync(
                env.ADEA_RELEASE_WORKER_PERMIT,
                env.ADEA_RELEASE_RENDERER_NONCE + '\n',
                {
                  flag: 'wx',
                }
              )
          }
          try {
            const response = await fetch(
              `http://127.0.0.1:${env.ADEA_SHELL_PORT}/adea-desktop-target.json`,
              { signal: AbortSignal.timeout(1000) }
            )
            const target = await response.json()
            const targetMatches =
              response.ok &&
              target.mode === 'release' &&
              target.cloudOrigin === recordedTarget.cloudOrigin
            lastProbeError = targetMatches
              ? 'target-ok'
              : `target-mismatch (HTTP ${response.status})`
            if (
              targetMatches &&
              child.exitCode === 0 &&
              macLaunchRecorded &&
              existsSync(env.ADEA_RELEASE_WORKER_PERMIT) &&
              existsSync(env.ADEA_RELEASE_RENDERER_OUTPUT)
            ) {
              rendererEvidence = JSON.parse(readFileSync(env.ADEA_RELEASE_RENDERER_OUTPUT, 'utf8'))
              validateRendererEvidence(rendererEvidence, `http://127.0.0.1:${env.ADEA_SHELL_PORT}`)
              launched = true
              break
            }
          } catch {
            lastProbeError = 'probe-failed'
          }
        }
        await delay(500)
      }
      if (!launched)
        throw new Error(
          'Installer did not produce the expected installed app and release client server'
        )
      await delay(3000)
      if (platform === 'macos-arm64' && !validateMacLaunchRequest(installerEnv))
        throw new Error('Extractor launch request is missing')
      rendererEvidence = JSON.parse(readFileSync(env.ADEA_RELEASE_RENDERER_OUTPUT, 'utf8'))
      validateRendererEvidence(rendererEvidence, `http://127.0.0.1:${env.ADEA_SHELL_PORT}`)
      const response = await fetch(`http://127.0.0.1:${env.ADEA_SHELL_PORT}/`, {
        signal: AbortSignal.timeout(1000),
      })
      if (!response.ok || !/<html|<!doctype/i.test(await response.text()))
        throw new Error('Installed app exited during startup')
      rendererEvidence = JSON.parse(readFileSync(env.ADEA_RELEASE_RENDERER_OUTPUT, 'utf8'))
      validateRendererEvidence(rendererEvidence, `http://127.0.0.1:${env.ADEA_SHELL_PORT}`)
      if (platform === 'macos-arm64' && !validateMacLaunchRequest(installerEnv))
        throw new Error('Extractor launch request is missing')
      const assets = [installer, archive].map(digest)
      if (JSON.stringify(assets) !== JSON.stringify(before))
        throw new Error('Tested artifacts changed during installation')
      writeFileSync(
        out,
        JSON.stringify(
          {
            schema: 2,
            ...identity,
            platform,
            installed: true,
            launched: true,
            rendererReady: true,
            rendererEvidence,
            assets,
            scope:
              'installed payload bytes and visible native DOM with two animation-frame samples; not product/native-profile acceptance',
          },
          null,
          2
        ) + '\n'
      )
    })()
  } catch (error) {
    smokeError = error
  }
  reportPhase('owned-process-cleanup')
  let cleanupError
  if (platform === 'windows-x64' && shortcutCleanup === 'not-required') {
    try {
      const cleanup = await cleanupShortcuts({
        child,
        nativeChild,
        env,
        installerEnv,
        nonce: env.ADEA_RELEASE_RENDERER_NONCE,
      })
      installerTreeCleanup = cleanup.installerTree
      guardedWorkerCleanup = cleanup.guardedWorker
      nativeChildCleanup = cleanup.nativeAppCleanup ?? 'not-running'
      shortcutCleanup = cleanup.confirmed ? 'confirmed' : 'unconfirmed'
      if (!cleanup.confirmed)
        cleanupError = new Error('Could not confirm owned Windows installer process cleanup')
    } catch (error) {
      shortcutCleanup = 'unconfirmed'
      cleanupError = error
    }
  }
  {
    if (platform === 'windows-x64' && child.exitCode === null && child.signalCode === null) {
      log.push(`\ninstaller child PowerShell: ${windowsInstallerChildStatus(child.pid, env)}\n`)
    }
    finalizeSmoke({
      tracePath: env.ADEA_RELEASE_TRACE,
      logPath: `${out}.log`,
      log,
      state: () =>
        `\nsmoke state: installed=${installedObserved}, installerExit=${child.exitCode}, installerSignal=${child.signalCode}, nativeExit=${nativeChild?.exitCode}, guardAck=${existsSync(env.ADEA_RELEASE_WORKER_ACK)}, permit=${existsSync(env.ADEA_RELEASE_WORKER_PERMIT)}, rendererProof=${existsSync(env.ADEA_RELEASE_RENDERER_OUTPUT)}, lastProbe=${lastProbeError}, shortcutCleanup=${shortcutCleanup}, installerTreeCleanup=${installerTreeCleanup}, guardedWorkerCleanup=${guardedWorkerCleanup}, nativeChildCleanup=${nativeChildCleanup}, profileCleanup=${profileCleanup}\n` +
        `owned paths: channel=${existsSync(dirname(dirname(installed)))}, app=${existsSync(dirname(installed))}, partial=${existsSync(join(dirname(dirname(installed)), 'self-extraction.partial'))}, version=${existsSync(join(installed, 'version.json'))}, main=${existsSync(join(installed, 'main.js'))}, build=${existsSync(join(installed, 'build.json'))}, worker=${existsSync(env.ADEA_RELEASE_WORKER_ENTRY)}, client=${existsSync(join(installed, 'app/client/index.html'))}, runtime=${existsSync(installedRuntime)}, launcher=${existsSync(installedLauncher)}\n`,
      child,
      nativeChild,
      flushes: [installerOutput, ...(nativeOutput ? [nativeOutput] : [])],
    })
    let profileCleanupError = 'not-attempted'
    if (shortcutQualification) {
      if (shortcutCleanup === 'unconfirmed') {
        profileCleanup = 'retained-until-runner-shutdown'
      } else {
        try {
          rmSync(profile, { recursive: true, force: true })
          profileCleanup = 'removed'
          profileCleanupError = 'none'
        } catch (error) {
          profileCleanup = 'failed'
          profileCleanupError = ['EPERM', 'EACCES', 'EBUSY', 'ENOTEMPTY', 'ENOENT'].includes(
            error?.code
          )
            ? error.code
            : 'other'
          try {
            rmSync(out, { force: true })
          } catch {
            // Do not replace the cleanup failure with receipt cleanup diagnostics.
          }
        }
      }
      try {
        writeFileSync(
          `${out}.log`,
          `${readFileSync(`${out}.log`, 'utf8')}\nqualification cleanup: process=${shortcutCleanup}, profile=${profileCleanup}, profileError=${profileCleanupError}\n`
        )
      } catch {
        // The GitHub-hosted runner still retires the disposable profile on teardown.
      }
      if (profileCleanup === 'failed')
        cleanupError = new Error('Could not remove the disposable Windows installer profile')
    }
    // The disposable hosted runner retires the isolated profile and app children.
  }
  reportPhase('cleanup-finished')
  if (cleanupError) {
    // A renderer receipt alone is not successful qualification when owned app
    // cleanup failed. Never retain a success receipt for later reuse.
    try {
      rmSync(out, { force: true })
    } catch {
      /* the failed step cannot publish */
    }
    throw cleanupError
  }
  if (smokeError) throw smokeError
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href)
  await runInstallerSmoke()
