// Installs GitButler only after the user said yes on the consent card. Adea never bundles `but` (FSL
// licence), never installs it through Homebrew, never runs a global `but agent setup`, and never
// edits the user's dotfiles.
// - macOS: downloads GitButler's own official `but-installer`, checks its size and code signature,
//   and runs it non-interactively at the version Adea was tested against (compat.json). Only
//   app.gitbutler.com and releases.gitbutler.com are contacted.
// - Linux: GitButler publishes no checksum for its Linux installer (adea-ai/ade/adea#253), so Adea
//   installs GitButler's verified Flathub app instead (`flatpak install --user`; Flatpak verifies
//   what it downloads) and puts a small `but` launcher for that app beside the install record.
import { childEnvPath, envPath } from '../env-path'
import { spawn } from 'node:child_process'
import { hostFile } from '../flatpak-host'
import { createHash } from 'node:crypto'
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { basename, delimiter, join } from 'node:path'

import compat from './compat.json'
import { withTelemetryOptOut } from '../telemetry-opt-out'

export type GitButlerInstallErrorCode =
  | 'gitbutler_install_unsupported'
  | 'gitbutler_flatpak_missing'
  | 'gitbutler_installer_untrusted'
  | 'gitbutler_installer_unverified'
  | 'gitbutler_install_failed'
  | 'gitbutler_install_timeout'
  | 'gitbutler_install_cancelled'

export class GitButlerInstallError extends Error {
  constructor(
    readonly code: GitButlerInstallErrorCode,
    message: string
  ) {
    super(message)
    this.name = 'GitButlerInstallError'
  }
}

export type InstallerInfo = Readonly<{
  url: string
  size: number
  os: string
  arch: string
  /** The installer's sha256, when GitButler's info publishes one (hex). */
  sha256?: string
}>

/** Where users install GitButler themselves where Adea can't. */
const MANUAL_INSTALL_HINT =
  'Install GitButler from gitbutler.com; ADEA then finds `but` in ~/.local/bin.'

/** What a Linux user without Flatpak is told. */
export const FLATPAK_MISSING_MESSAGE =
  'ADEA installs GitButler on Linux from Flathub, which needs Flatpak. Install Flatpak for your ' +
  'distribution (see flatpak.org/setup), then click Install again.'

/** The `but` launcher Adea writes for GitButler's Flathub app, beside the install record. */
export const flatpakButPath = (root: string) => join(root, 'bin', 'but')

/** The launcher: runs the `but` CLI GitButler's Flathub app ships, with the caller's arguments. */
function legacyFlatpakButLauncher(flatpak: string): string {
  if (!flatpak.startsWith('/') || /['\n\r\0]/.test(flatpak))
    throw new GitButlerInstallError('gitbutler_install_failed', `unusable flatpak path: ${flatpak}`)
  return [
    '#!/bin/sh',
    `# Written by ADEA: runs \`but\` from GitButler's Flathub app (${compat.flathub.appId}).`,
    `exec '${flatpak}' run --command=but ${compat.flathub.appId} "$@"`,
    '',
  ].join('\n')
}

export function flatpakButLauncher(flatpak: string): string {
  legacyFlatpakButLauncher(flatpak) // Validate before embedding in the script.
  return [
    '#!/bin/sh',
    `# Written by ADEA: runs \`but\` from GitButler's Flathub app (${compat.flathub.appId}).`,
    // Flatpak's host permission excludes /tmp. Only grant the selected repository and, for a
    // linked worktree, its common Git directory; never expose all of the host's temporary files.
    // Preserve trailing newlines in paths while removing Git's one output delimiter. Shell command
    // substitution would otherwise silently strip them and could grant a different directory.
    'repo=$(git rev-parse --show-toplevel 2>/dev/null && printf x) || repo=',
    'repo=${repo%x}; repo=${repo%?}',
    'common=$(git rev-parse --path-format=absolute --git-common-dir 2>/dev/null && printf x) || common=',
    'common=${common%x}; common=${common%?}',
    "newline='\n'",
    'for path in "$repo" "$common"; do',
    '  case "$path" in',
    '    /tmp) echo "GitButler cannot grant access to all of /tmp; move this repository to its own directory." >&2; exit 1 ;;',
    '    /tmp/*) case "$path" in *:*|*"$newline"*) echo "GitButler cannot safely grant this temporary path; move the repository to a path without colons or newlines." >&2; exit 1 ;; esac ;;',
    '  esac',
    'done',
    'set -- --command=but ' + compat.flathub.appId + ' "$@"',
    'case "$repo" in /tmp/*) set -- "--filesystem=$repo" "$@" ;; esac',
    'case "$common" in /tmp/*) case "$common" in "$repo"/*) ;; *) set -- "--filesystem=$common" "$@" ;; esac ;; esac',
    `exec '${flatpak}' run "$@"`,
    '',
  ].join('\n')
}

/** Upgrade only the exact launcher Adea previously wrote, preserving customized files. */
export function upgradeLegacyFlatpakLauncher(root: string): void {
  const path = flatpakButPath(root)
  try {
    const record = JSON.parse(readFileSync(installRecordPath(root), 'utf8')) as Record<
      string,
      unknown
    >
    if (
      record.path !== path ||
      record.source !== 'flathub' ||
      record.appId !== compat.flathub.appId
    )
      return
    const stat = lstatSync(path)
    if (!stat.isFile() || (stat.mode & 0o777) !== 0o755) return
    const current = readFileSync(path, 'utf8')
    const match = current.match(/\nexec '([^'\n]+)' run --command=but /)
    if (!match || current !== legacyFlatpakButLauncher(match[1]!)) return
    const next = `${path}.${process.pid}.upgrade`
    writeFileSync(next, flatpakButLauncher(match[1]!), { mode: 0o755, flag: 'wx' })
    try {
      chmodSync(next, 0o755)
      if (readFileSync(path, 'utf8') !== current) return
      renameSync(next, path)
    } finally {
      rmSync(next, { force: true })
    }
  } catch {
    // A missing, changed or unwritable launcher is left alone; detection still reports it normally.
  }
}

/** The first `flatpak` on PATH, then the usual places. */
export function flatpakCandidates(env: Readonly<Record<string, string | undefined>>): string[] {
  const fromPath = (envPath(env) ?? '')
    .split(delimiter)
    .filter((dir) => dir.startsWith('/'))
    .map((dir) => join(dir, 'flatpak'))
  return [...new Set([...fromPath, '/usr/bin/flatpak', '/usr/local/bin/flatpak'])]
}

/**
 * GitButler's installer endpoint names. macOS verifies the download with `codesign`. Linux goes
 * through Flathub instead (see the top of this file).
 */
function installerTarget(
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch
): Readonly<{ os: 'macos' | 'linux'; arch: 'aarch64' | 'x86_64' }> {
  const cpu = ({ arm64: 'aarch64', x64: 'x86_64' } as Record<string, 'aarch64' | 'x86_64'>)[arch]
  const os = platform === 'darwin' ? 'macos' : platform === 'linux' ? 'linux' : undefined
  if (!os || !cpu)
    throw new GitButlerInstallError(
      'gitbutler_install_unsupported',
      `ADEA can't install GitButler on ${platform}/${arch}. ${MANUAL_INSTALL_HINT}`
    )
  return { os, arch: cpu }
}

/** Throws unless `url` is https on one of GitButler's two installer hosts. */
export function assertAllowedUrl(url: string): URL {
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    throw new GitButlerInstallError('gitbutler_installer_untrusted', `not a URL: ${url}`)
  }
  if (parsed.protocol !== 'https:' || !compat.installer.allowedHosts.includes(parsed.hostname))
    throw new GitButlerInstallError(
      'gitbutler_installer_untrusted',
      `refusing installer from ${parsed.protocol}//${parsed.hostname}`
    )
  if (parsed.username || parsed.password || parsed.port)
    throw new GitButlerInstallError(
      'gitbutler_installer_untrusted',
      'installer URL has credentials or a port'
    )
  return parsed
}

export function decodeInstallerInfo(value: unknown): InstallerInfo {
  const o = (typeof value === 'object' && value !== null ? value : {}) as Record<string, unknown>
  if (
    typeof o.url !== 'string' ||
    typeof o.size !== 'number' ||
    !Number.isInteger(o.size) ||
    o.size <= 0 ||
    o.size > 64 * 1024 * 1024 ||
    typeof o.os !== 'string' ||
    typeof o.arch !== 'string'
  )
    throw new GitButlerInstallError(
      'gitbutler_installer_untrusted',
      'unexpected installer info from GitButler'
    )
  assertAllowedUrl(o.url)
  if (o.sha256 !== undefined && (typeof o.sha256 !== 'string' || !/^[0-9a-f]{64}$/i.test(o.sha256)))
    throw new GitButlerInstallError(
      'gitbutler_installer_untrusted',
      'unexpected installer checksum from GitButler'
    )
  return {
    url: o.url,
    size: o.size,
    os: o.os,
    arch: o.arch,
    ...(typeof o.sha256 === 'string' ? { sha256: o.sha256.toLowerCase() } : {}),
  }
}

type InstallProgress = Readonly<{
  phase: 'resolving' | 'downloading' | 'verifying' | 'installing' | 'done'
  /** 0..1 when known. */
  fraction?: number
  line?: string
}>

export type FetchLike = (
  url: string,
  init?: { signal?: AbortSignal; redirect?: 'manual' | 'follow' | 'error' }
) => Promise<Response>
export type RunProcess = (
  command: string,
  args: readonly string[],
  options: Readonly<{
    env: Record<string, string>
    timeoutMs: number
    signal?: AbortSignal
    onLine?: (line: string) => void
  }>
) => Promise<Readonly<{ exitCode: number; output: string }>>

/**
 * No TTY (stdin ignored), bounded, cancellable; streams output line by line. Also runs the
 * prerequisite probes and installers (../prerequisites).
 */
export const runProcess: RunProcess = (command, args, options) =>
  new Promise((resolve, reject) => {
    // Cancelled between two steps: an aborted signal never fires again, so the next would run.
    if (options.signal?.aborted) {
      reject(new GitButlerInstallError('gitbutler_install_cancelled', 'install cancelled'))
      return
    }
    const child = spawn(command, [...args], {
      env: withTelemetryOptOut(options.env),
      stdio: ['ignore', 'pipe', 'pipe'],
      shell: false,
      detached: false,
    })
    let output = ''
    let pending = ''
    const onData = (chunk: Buffer) => {
      const text = chunk.toString('utf8')
      if (output.length < 32_768) output += text
      pending += text
      const lines = pending.split(/\r?\n|\r/)
      pending = lines.pop() ?? ''
      for (const line of lines) if (line.trim()) options.onLine?.(line)
    }
    child.stdout.on('data', onData)
    child.stderr.on('data', onData)
    let settled = false
    const finish = (fn: () => void) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      options.signal?.removeEventListener('abort', onAbort)
      fn()
    }
    const timer = setTimeout(() => {
      child.kill('SIGKILL')
      finish(() =>
        reject(
          new GitButlerInstallError(
            'gitbutler_install_timeout',
            `${basename(command)} took longer than ${Math.ceil(options.timeoutMs / 1000)} seconds`
          )
        )
      )
    }, options.timeoutMs)
    const onAbort = () => {
      child.kill('SIGTERM')
      finish(() =>
        reject(new GitButlerInstallError('gitbutler_install_cancelled', 'install cancelled'))
      )
    }
    options.signal?.addEventListener('abort', onAbort, { once: true })
    child.on('error', (error) => finish(() => reject(error)))
    child.on('close', (code) => {
      if (pending.trim()) options.onLine?.(pending)
      finish(() => resolve({ exitCode: code ?? -1, output }))
    })
  })

export type GitButlerInstallerInput = Readonly<{
  /** `<data>/tools/gitbutler`: holds the downloaded installer and the install record. */
  root: string
  fetch?: FetchLike
  run?: RunProcess
  platform?: NodeJS.Platform
  arch?: string
  /** Re-detects after the installer finishes; returns the `but` path it found. */
  locate: () => Promise<string | undefined>
  env?: Readonly<Record<string, string | undefined>>
  /** For tests: whether a path exists (Linux looks for `flatpak` with it). */
  exists?: (path: string) => boolean
}>

export const installRecordPath = (root: string) => join(root, 'adea-install.json')

/** The last three lines of a process's output, for an error message. */
const lastLines = (output: string) => output.trim().split('\n').slice(-3).join(' ')

export type GitButlerInstaller = Readonly<{
  /** The installer's size and the version Adea will ask for, for the consent caption. */
  info(): Promise<Readonly<{ version: string; downloadMb: number; source: InstallSource }>>
  /** Single-flight. Resolves with the installed `but` path. */
  install(
    options: Readonly<{ onProgress?: (progress: InstallProgress) => void; signal?: AbortSignal }>
  ): Promise<string>
}>

/** Where GitButler comes from: its official installer (macOS) or its Flathub app (Linux). */
export type InstallSource = 'installer' | 'flathub'

export const installSourceFor = (platform: NodeJS.Platform): InstallSource =>
  platform === 'linux' ? 'flathub' : 'installer'

/** The approximate download for the consent caption. */
export const approxDownloadMb = (source: InstallSource): number =>
  source === 'flathub' ? compat.flathub.approxDownloadMb : compat.installer.approxDownloadMb

export function createGitButlerInstaller(input: GitButlerInstallerInput): GitButlerInstaller {
  const doFetch: FetchLike = input.fetch ?? ((url, init) => fetch(url, init))
  const run = input.run ?? runProcess
  const exists = input.exists ?? ((path: string) => existsSync(hostFile(path)))
  const source = installSourceFor(input.platform ?? process.platform)
  let inFlight: Promise<string> | undefined

  async function info() {
    // macOS: the CLI installer is small and then fetches GitButler.app itself. Show the whole download.
    return { version: compat.tested, downloadMb: approxDownloadMb(source), source }
  }

  function writeInstallRecord(record: Record<string, unknown>): void {
    writeFileSync(
      installRecordPath(input.root),
      `${JSON.stringify({ ...record, installedAt: new Date().toISOString() }, null, 2)}\n`
    )
  }

  /** Linux: GitButler's verified Flathub app, for this user only, and a `but` launcher for it. */
  async function installFromFlathub(
    options: Readonly<{ onProgress?: (progress: InstallProgress) => void; signal?: AbortSignal }>
  ): Promise<string> {
    const progress = options.onProgress ?? (() => {})
    progress({ phase: 'resolving', fraction: 0 })
    const from = input.env ?? process.env
    // Flatpak keeps a user installation under XDG_DATA_HOME and talks to the session bus.
    const env: Record<string, string> = {
      PATH: envPath(from) ?? '/usr/bin:/bin',
      HOME: from.HOME ?? '',
    }
    for (const name of ['XDG_DATA_HOME', 'XDG_RUNTIME_DIR', 'DBUS_SESSION_BUS_ADDRESS'] as const) {
      const value = from[name]
      if (value) env[name] = value
    }
    let flatpak: string | undefined
    for (const candidate of flatpakCandidates(env)) {
      if (!exists(candidate)) continue
      const probe = await run(candidate, ['--version'], {
        env,
        timeoutMs: 10_000,
        signal: options.signal,
      }).catch(() => undefined)
      if (probe?.exitCode === 0 && /^Flatpak \d/m.test(probe.output)) {
        flatpak = candidate
        break
      }
    }
    if (!flatpak)
      throw new GitButlerInstallError('gitbutler_flatpak_missing', FLATPAK_MISSING_MESSAGE)
    const launcher = flatpakButLauncher(flatpak)

    progress({ phase: 'verifying', fraction: 0.05 })
    const remote = await run(
      flatpak,
      ['remote-add', '--user', '--if-not-exists', compat.flathub.remote, compat.flathub.repoUrl],
      { env, timeoutMs: 60_000, signal: options.signal }
    )
    if (remote.exitCode !== 0)
      throw new GitButlerInstallError(
        'gitbutler_install_failed',
        `flatpak could not add Flathub for this user (exit ${remote.exitCode}): ${lastLines(remote.output)}`
      )

    progress({ phase: 'installing', fraction: 0.1 })
    let lines = 0
    const result = await run(
      flatpak,
      [
        'install',
        '--user',
        '--noninteractive',
        '--or-update',
        compat.flathub.remote,
        compat.flathub.appId,
      ],
      {
        env,
        timeoutMs: compat.flathub.timeoutMs,
        signal: options.signal,
        onLine: (line) => {
          lines += 1
          // Flatpak's percentages are per download; ease toward 95% as it prints.
          progress({
            phase: 'installing',
            fraction: Math.min(0.95, 0.1 + 0.85 * (1 - 1 / (1 + lines / 8))),
            line,
          })
        },
      }
    )
    if (result.exitCode !== 0)
      throw new GitButlerInstallError(
        'gitbutler_install_failed',
        `flatpak could not install ${compat.flathub.appId} (exit ${result.exitCode}): ${lastLines(result.output)}`
      )

    const path = flatpakButPath(input.root)
    mkdirSync(join(input.root, 'bin'), { recursive: true })
    const temporary = `${path}.${process.pid}.tmp`
    writeFileSync(temporary, launcher, { mode: 0o755 })
    chmodSync(temporary, 0o755)
    renameSync(temporary, path)
    const found = await input.locate()
    if (!found)
      throw new GitButlerInstallError(
        'gitbutler_install_failed',
        `GitButler installed from Flathub, but its \`but\` did not answer`
      )
    writeInstallRecord({ path: found, source: 'flathub', appId: compat.flathub.appId })
    progress({ phase: 'done', fraction: 1 })
    return found
  }

  async function getJson(url: string, signal?: AbortSignal): Promise<unknown> {
    assertAllowedUrl(url)
    const response = await doFetch(url, { signal, redirect: 'error' })
    if (!response.ok)
      throw new GitButlerInstallError(
        'gitbutler_install_failed',
        `GitButler installer info returned ${response.status}`
      )
    return response.json()
  }

  async function resolveInfo(signal?: AbortSignal): Promise<InstallerInfo> {
    const target = installerTarget(input.platform, input.arch)
    return decodeInstallerInfo(
      await getJson(`${compat.installer.infoUrl}/${target.os}/${target.arch}`, signal)
    )
  }

  async function installOnce(
    options: Readonly<{ onProgress?: (progress: InstallProgress) => void; signal?: AbortSignal }>
  ): Promise<string> {
    const target = installerTarget(input.platform, input.arch)
    if (target.os === 'linux') return installFromFlathub(options)
    const progress = options.onProgress ?? (() => {})
    progress({ phase: 'resolving', fraction: 0 })
    const meta = await resolveInfo(options.signal)

    progress({ phase: 'downloading', fraction: 0.05 })
    const response = await doFetch(assertAllowedUrl(meta.url).toString(), {
      signal: options.signal,
      redirect: 'error',
    })
    if (!response.ok || !response.body)
      throw new GitButlerInstallError(
        'gitbutler_install_failed',
        `download failed (${response.status})`
      )
    const chunks: Uint8Array[] = []
    let received = 0
    const reader = response.body.getReader()
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      received += value.byteLength
      if (received > meta.size)
        throw new GitButlerInstallError(
          'gitbutler_installer_unverified',
          'installer is larger than GitButler said'
        )
      chunks.push(value)
      progress({ phase: 'downloading', fraction: 0.05 + 0.25 * (received / meta.size) })
    }
    if (received !== meta.size)
      throw new GitButlerInstallError(
        'gitbutler_installer_unverified',
        'installer size does not match'
      )

    const bytes = Buffer.concat(chunks)
    if (meta.sha256 && createHash('sha256').update(bytes).digest('hex') !== meta.sha256)
      throw new GitButlerInstallError(
        'gitbutler_installer_unverified',
        'the GitButler installer checksum does not match'
      )
    mkdirSync(input.root, { recursive: true })
    const installer = join(input.root, 'but-installer')
    rmSync(installer, { force: true })
    writeFileSync(installer, bytes, { mode: 0o700 })
    chmodSync(installer, 0o700)

    progress({ phase: 'verifying', fraction: 0.32 })
    const env = {
      PATH:
        envPath(input.env ?? {}) ?? childEnvPath(process.env, process.platform, '/usr/bin:/bin'),
      HOME: input.env?.HOME ?? process.env.HOME ?? '',
    }
    const verify = await run('/usr/bin/codesign', ['--verify', '--strict', installer], {
      env,
      timeoutMs: 30_000,
      signal: options.signal,
    })
    if (verify.exitCode !== 0) {
      rmSync(installer, { force: true })
      throw new GitButlerInstallError(
        'gitbutler_installer_unverified',
        'the GitButler installer signature did not verify'
      )
    }

    progress({ phase: 'installing', fraction: 0.35 })
    let lines = 0
    const result = await run(installer, [], {
      env: { ...env, GITBUTLER_NONINTERACTIVE: '1', GITBUTLER_VERSION: compat.tested },
      timeoutMs: compat.installer.timeoutMs,
      signal: options.signal,
      onLine: (line) => {
        lines += 1
        // The installer has no machine-readable progress; ease toward 95% as it prints.
        progress({
          phase: 'installing',
          fraction: Math.min(0.95, 0.35 + 0.6 * (1 - 1 / (1 + lines / 8))),
          line,
        })
      },
    }).finally(() => rmSync(installer, { force: true }))
    if (result.exitCode !== 0)
      throw new GitButlerInstallError(
        'gitbutler_install_failed',
        `the GitButler installer exited with ${result.exitCode}: ${lastLines(result.output)}`
      )
    const path = await input.locate()
    if (!path)
      throw new GitButlerInstallError(
        'gitbutler_install_failed',
        'GitButler installed, but `but` was not found'
      )
    writeInstallRecord({ path, version: compat.tested })
    progress({ phase: 'done', fraction: 1 })
    return path
  }

  return {
    info,
    install(options) {
      inFlight ??= installOnce(options).finally(() => {
        inFlight = undefined
      })
      return inFlight
    },
  }
}
