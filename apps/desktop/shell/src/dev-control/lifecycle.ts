// Dev lifecycle helpers for the Adea (Dev) control plane:
// - Smart `pull` (fast-forward managed worktree, classify diff, rebuild workspace deps, pick lightest restart)
// - Checkout status summary (HEAD, dirty, behind origin/main)
// - Bounded log tail reader for `~/Library/Logs/Adea (Dev).log`
import { existsSync, openSync, readSync, closeSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

import {
  devPullStatus,
  pullLatestMain,
  type DevPullEnv,
  type DevPullResult,
  type DevPullRun,
} from '../dev-pull'
import { createPiHostPrefetch, withPiHostNote, type DevPullPiHost } from '../dev-pull-pi-host'

export type DevRestartKind = 'none' | 'reload' | 'shell' | 'full'

export type DevPullClassification = Readonly<{
  restartKind: DevRestartKind
  needsDepsRebuild: boolean
}>

export type SmartDevPullResult = DevPullResult &
  Readonly<{
    changedFiles: readonly string[]
    rebuiltDeps: boolean
    restartKind: DevRestartKind
    /** The Pi host the pulled commit pins, once its bundle was verified. */
    piHost?: DevPullPiHost
  }>

export type DevCheckoutSummary = Readonly<{
  checkout: string
  isManagedWorktree: boolean
  head?: string
  shortHead?: string
  dirty: boolean
  dirtyFiles: readonly string[]
  behind?: number
  statusMessage?: string
}>

/**
 * What the running live runner loaded once at its start: only a new runner picks a change up.
 * apps/desktop/scripts holds the entries, these the modules behind them.
 */
const RUNNER_MODULES: ReadonlySet<string> = new Set([
  'scripts/desktop/live.ts',
  'scripts/desktop/live-pi-host.ts',
  'scripts/desktop/live-preflight.ts',
  'scripts/desktop/live-workspace.ts',
  'scripts/desktop/stage-shell.ts',
])

/**
 * Classifies changed files between `from..to` to determine the lightest safe refresh:
 * - Lockfile, root package.json, or live launcher scripts → full runner restart (exit 75)
 * - Desktop shell sources → shell-only restart (exit 76; Vite & Herdr stay up)
 * - Workspace packages → rebuild desktop client deps + reload (or shell restart if shell-shared)
 * - Web UI sources only → Vite HMR / gentle reload
 */
export function classifyPullChanges(changedFiles: readonly string[]): DevPullClassification {
  if (changedFiles.length === 0) {
    return { restartKind: 'none', needsDepsRebuild: false }
  }
  const hasFullTrigger = changedFiles.some(
    (file) =>
      file === 'bun.lock' ||
      file === 'package.json' ||
      file.startsWith('apps/desktop/scripts/') ||
      RUNNER_MODULES.has(file) ||
      file === 'apps/desktop/shell/package.json'
  )
  if (hasFullTrigger) {
    return { restartKind: 'full', needsDepsRebuild: false }
  }
  const hasPackageChange = changedFiles.some((file) => file.startsWith('packages/'))
  const hasShellChange = changedFiles.some(
    (file) =>
      file.startsWith('apps/desktop/shell/') ||
      file.startsWith('packages/types/') ||
      file.startsWith('packages/auth/') ||
      file.startsWith('packages/db/')
  )
  if (hasShellChange) {
    return { restartKind: 'shell', needsDepsRebuild: hasPackageChange }
  }
  if (hasPackageChange) {
    return { restartKind: 'reload', needsDepsRebuild: true }
  }
  return { restartKind: 'reload', needsDepsRebuild: false }
}

/**
 * Fast-forwards the managed `Adea (Dev)` worktree to `origin/main`, classifies what changed,
 * and rebuilds workspace client dependencies when needed. The Pi host `origin/main` pins is fetched
 * and verified first; when it cannot be, the pull stops and the running app keeps its own.
 */
export function pullAndPrepareDevWorktree(input: {
  run: DevPullRun
  checkout: string
  env: DevPullEnv
  noRestart?: boolean
}): SmartDevPullResult {
  const prefetch = createPiHostPrefetch(input)
  const pulled = pullLatestMain({ ...input, beforeMove: prefetch.beforeMove })
  const piHost = prefetch.piHost()
  if (!pulled.ok || !pulled.from || !pulled.to || !pulled.commits) {
    return {
      ...withPiHostNote(pulled, piHost, false),
      ...(piHost ? { piHost } : {}),
      changedFiles: [],
      rebuiltDeps: false,
      restartKind: 'none',
    }
  }

  const diff = input.run('git', ['diff', '--name-only', pulled.from, pulled.to], input.checkout)
  const changedFiles =
    diff.status === 0
      ? diff.output
          .split('\n')
          .map((line) => line.trim())
          .filter((line) => line !== '')
      : []

  const classification = classifyPullChanges(changedFiles)
  const shouldRebuildDeps =
    classification.needsDepsRebuild ||
    (input.noRestart === true &&
      (pulled.installed === true || changedFiles.some((file) => file.startsWith('packages/'))))
  let rebuiltDeps = false
  if (shouldRebuildDeps) {
    const build = input.run('bun', ['run', 'build:desktop-client-deps'], input.checkout)
    if (build.status !== 0) {
      const tail = build.output.trim().split('\n').slice(-1)[0] ?? 'build failed'
      return {
        ...pulled,
        ok: false,
        changedFiles,
        rebuiltDeps: false,
        restartKind: 'none',
        message: `Pulled ${pulled.commits} commit(s), but rebuilding workspace deps failed: ${tail}`,
      }
    }
    rebuiltDeps = true
  }

  const restarts =
    input.noRestart !== true &&
    (classification.restartKind === 'shell' || classification.restartKind === 'full')
  return {
    ...withPiHostNote(pulled, piHost, restarts),
    ...(piHost ? { piHost } : {}),
    changedFiles,
    rebuiltDeps,
    restartKind: classification.restartKind,
  }
}

/**
 * Returns a read-only snapshot of the running checkout's git state and how far it is behind `origin/main`.
 */
export function devCheckoutSummary(input: {
  run: DevPullRun
  checkout: string
  env: DevPullEnv
  skipFetch?: boolean
}): DevCheckoutSummary {
  const isManagedWorktree = input.env.ADEA_DEV_WORKTREE === '1'
  const headRes = input.run('git', ['rev-parse', 'HEAD'], input.checkout)
  const head = headRes.status === 0 ? headRes.output.trim() : undefined
  const shortHead = head ? head.slice(0, 7) : undefined

  const dirtyRes = input.run('git', ['status', '--porcelain'], input.checkout)
  const dirtyFiles =
    dirtyRes.status === 0
      ? dirtyRes.output
          .split('\n')
          .map((line) => line.trim())
          .filter((line) => line !== '')
      : []

  let behind: number | undefined
  let statusMessage: string | undefined
  if (!input.skipFetch && isManagedWorktree) {
    const status = devPullStatus(input)
    behind = status.behind
    statusMessage = status.message
  }

  return {
    checkout: input.checkout,
    isManagedWorktree,
    ...(head ? { head, shortHead } : {}),
    dirty: dirtyFiles.length > 0,
    dirtyFiles: dirtyFiles.slice(0, 20),
    ...(behind !== undefined ? { behind } : {}),
    ...(statusMessage ? { statusMessage } : {}),
  }
}

export function defaultDevLogPath(
  platform: NodeJS.Platform = process.platform,
  home: string = homedir()
): string {
  if (platform === 'darwin') return join(home, 'Library/Logs/Adea (Dev).log')
  return join(home, '.local/state/adea-dev.log')
}

const MAX_LOG_READ_BYTES = 256 * 1024

const NOISE_LINE_PATTERNS = [
  '[STRICT_READ_UNTRACKED]',
  '[ui-sdk] tooltip#',
  '  in <StartClient>',
  '  at ../../node_modules/',
]

export type ReadDevLogOptions = Readonly<{
  lines?: number
  grep?: string
  errorsOnly?: boolean
  noNoise?: boolean
}>

export function filterDevLogLines(lines: readonly string[], opts: ReadDevLogOptions): string[] {
  let filtered = [...lines]
  if (opts.noNoise) {
    filtered = filtered.filter((line) => !NOISE_LINE_PATTERNS.some((pat) => line.includes(pat)))
  }
  if (opts.errorsOnly) {
    filtered = filtered.filter((line) =>
      /error|exception|failed|fatal|crash|unhandled|\[console\.error\]/i.test(line)
    )
  }
  if (opts.grep && opts.grep.trim() !== '') {
    const needle = opts.grep.toLowerCase()
    filtered = filtered.filter((line) => line.toLowerCase().includes(needle))
  }
  return filtered
}

/**
 * Reads the last `lineCount` lines from the Adea (Dev) log file without loading multi-megabyte files,
 * with optional noise filtering and substring/error filtering.
 */
export function readDevLogTail(
  logPath: string,
  options: number | ReadDevLogOptions = 100
): Readonly<{ path: string; exists: boolean; lines: readonly string[] }> {
  const opts: ReadDevLogOptions = typeof options === 'number' ? { lines: options } : options
  const clamped = Math.max(1, Math.min(2000, Math.floor(opts.lines ?? 100) || 100))
  if (!existsSync(logPath)) {
    return { path: logPath, exists: false, lines: [] }
  }
  const size = statSync(logPath).size
  const readLength = Math.min(size, MAX_LOG_READ_BYTES)
  const startOffset = Math.max(0, size - readLength)
  const buffer = Buffer.alloc(readLength)
  const fd = openSync(logPath, 'r')
  try {
    readSync(fd, buffer, 0, readLength, startOffset)
  } finally {
    closeSync(fd)
  }
  const text = buffer.toString('utf8')
  const allLines = text.split('\n')
  if (allLines.length > 0 && allLines[allLines.length - 1] === '') {
    allLines.pop()
  }
  return {
    path: logPath,
    exists: true,
    lines: filterDevLogLines(allLines, opts).slice(-clamped),
  }
}
