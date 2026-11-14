// Installs GitButler with GitButler's own official `but-installer`, and only after the user said yes
// on the consent card. Adea never bundles `but` (FSL licence), never installs it through Homebrew,
// never runs a global `but agent setup`, and never edits the user's dotfiles: it downloads the
// installer GitButler publishes, checks it, and runs it non-interactively at the version Adea was
// tested against (compat.json). Only app.gitbutler.com and releases.gitbutler.com are contacted.
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmodSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import compat from './compat.json'

export type GitButlerInstallErrorCode =
  | 'gitbutler_install_unsupported'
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

/** Where Linux users install GitButler themselves while no checksum is published. */
const MANUAL_INSTALL_HINT =
  'Install GitButler from gitbutler.com; Adea then finds `but` in ~/.local/bin.'

/**
 * GitButler's installer endpoint names. macOS verifies the download with `codesign`; Linux has
 * none, so it needs the sha256 GitButler's installer info publishes (and refuses without one).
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

/** No TTY (stdin ignored), bounded, cancellable; streams output line by line. */
const runProcess: RunProcess = (command, args, options) =>
  new Promise((resolve, reject) => {
    const child = spawn(command, [...args], {
      env: options.env,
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
            'the GitButler installer took longer than 5 minutes'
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
}>

export const installRecordPath = (root: string) => join(root, 'adea-install.json')

export type GitButlerInstaller = Readonly<{
  /** The installer's size and the version Adea will ask for, for the consent caption. */
  info(): Promise<Readonly<{ version: string; downloadMb: number }>>
  /** Single-flight. Resolves with the installed `but` path. */
  install(
    options: Readonly<{ onProgress?: (progress: InstallProgress) => void; signal?: AbortSignal }>
  ): Promise<string>
}>

/** The version Adea asks for and the approximate download, for the consent caption. */
async function info() {
  // The CLI installer is small; it then fetches GitButler.app itself. Show the whole download.
  return { version: compat.tested, downloadMb: compat.installer.approxDownloadMb }
}

export function createGitButlerInstaller(input: GitButlerInstallerInput): GitButlerInstaller {
  const doFetch: FetchLike = input.fetch ?? ((url, init) => fetch(url, init))
  const run = input.run ?? runProcess
  let inFlight: Promise<string> | undefined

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
    const progress = options.onProgress ?? (() => {})
    progress({ phase: 'resolving', fraction: 0 })
    const meta = await resolveInfo(options.signal)
    const target = installerTarget(input.platform, input.arch)
    // Linux has no codesign: without a published checksum there is nothing to verify against.
    if (target.os === 'linux' && !meta.sha256)
      throw new GitButlerInstallError(
        'gitbutler_installer_unverified',
        `GitButler doesn't publish a checksum for its Linux installer, so ADEA won't run it. ${MANUAL_INSTALL_HINT}`
      )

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
      PATH: input.env?.PATH ?? process.env.PATH ?? '/usr/bin:/bin',
      HOME: input.env?.HOME ?? process.env.HOME ?? '',
    }
    const verify =
      target.os === 'macos'
        ? await run('/usr/bin/codesign', ['--verify', '--strict', installer], {
            env,
            timeoutMs: 30_000,
            signal: options.signal,
          })
        : { exitCode: 0, output: '' } // Linux: the sha256 above is the check.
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
        `the GitButler installer exited with ${result.exitCode}: ${result.output.trim().split('\n').slice(-3).join(' ')}`
      )
    const path = await input.locate()
    if (!path)
      throw new GitButlerInstallError(
        'gitbutler_install_failed',
        'GitButler installed, but `but` was not found'
      )
    writeFileSync(
      installRecordPath(input.root),
      `${JSON.stringify({ path, version: compat.tested, installedAt: new Date().toISOString() }, null, 2)}\n`
    )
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
