// Machine-wide process inventory (spec "Machine-wide inventory and foreign
// stop"). Agents leave servers, debuggers, and automation browsers running
// outside Adea's launch records, so under the default `machine` coverage the
// resources sheet lists them as foreign rows.
//
// Every observation is bounded and read-only: one `ps` listing per pull, one
// loopback listener scan at most every visible sample interval (never faster
// than 2 s), and one working-directory lookup for rows not seen before, each
// through the capped command runner (5 s, 1 MiB). A failed or truncated
// observation leaves its fields absent; it is never reported as empty truth.
//
// Attribution and protection are display and policy inputs only. Nothing in
// this module grants authority to signal a process: the foreign stop path
// re-proves identity, owner, and protection immediately before every signal.
import { machinePid } from '../../flatpak-host'
import { createHash } from 'node:crypto'
import { statfsSync } from 'node:fs'
import { cpus, freemem, homedir, totalmem } from 'node:os'
import { basename } from 'node:path'

import type {
  ForeignProcessAttribution,
  ForeignProcessProtection,
  ForeignProcessRecord,
  MachineResourceSummary,
  ResourcePreferences,
} from '../../../../../../packages/types/src/dev-runtime'
import { parseLsofOutput } from '../browser/port-inventory'
import { classifyAdeaTree, summarizeAdeaMemory } from './adea-memory'
import { completed, createCappedCommandRunner, type CappedCommandRunner } from './capped-command'
import { MIN_CPU_INTERVAL_MS } from './metrics'
import { macFootprintReader, type FootprintReader } from './process-footprint'
import { parseCpuSeconds } from './sample-processes'

/** Largest remaining Adea-user processes listed besides listeners and automation apps. */
const MAX_LARGEST_FOREIGN_ROWS = 64
/** Hard cap on emitted foreign rows per observation. */
const MAX_FOREIGN_ROWS = 256
/** Parent-chain hops walked for harness attribution. */
const MAX_ATTRIBUTION_HOPS = 16
/** Foreign history window and the number of points a row carries. */
const FOREIGN_HISTORY_WINDOW_MS = 10 * 60_000
const FOREIGN_HISTORY_POINTS = 30
/** The listener scan never runs faster than this. */
const MIN_LISTENER_SCAN_INTERVAL_MS = 2_000
const COMMAND_PREVIEW_MAX = 160
const LABEL_MAX = 128

/**
 * Fixed executable matchers shipped with Adea. The `recognizedHarnesses`
 * preference only selects which of these are on; a user can never supply a
 * pattern of their own.
 */
export const HARNESS_EXECUTABLES: Readonly<Record<string, readonly string[]>> = {
  'Claude Code': ['claude'],
  Codex: ['codex'],
  Antigravity: ['agy'],
  OpenCode: ['opencode'],
  Hermes: ['hermes'],
  Cursor: ['cursor-agent'],
  Aider: ['aider'],
  'Gemini CLI': ['gemini'],
  Pi: ['pi'],
  Kiro: ['kiro-cli', 'kiro-cli-chat'],
  Devin: ['devin'],
  Kilo: ['kilo', 'kilocode'],
  'Qwen Code': ['qwen'],
  Goose: ['goose'],
  'Copilot CLI': ['copilot'],
  Auggie: ['auggie'],
}

/** Every shipped harness, for sorting Adea's own processes (display only, never policy). */
const ALL_HARNESSES = Object.keys(HARNESS_EXECUTABLES)

/** Executable path prefixes that belong to the operating system. */
const SYSTEM_PATH_PREFIXES = [
  '/System/',
  '/usr/libexec/',
  '/usr/sbin/',
  '/sbin/',
  '/Library/Apple/',
]
const SYSTEM_NAMES = new Set([
  // macOS
  'kernel_task',
  'launchd',
  'WindowServer',
  'loginwindow',
  // Linux: `comm` carries no path (and at most 15 characters), so the session
  // services a user owns are named here.
  'systemd',
  '(sd-pam)',
  'dbus-daemon',
  'dbus-broker',
  'dbus-broker-lau',
  'pipewire',
  'pipewire-pulse',
  'wireplumber',
  'Xorg',
  'Xwayland',
  'Hyprland',
  'gnome-shell',
  'gnome-session-b',
  'kwin_wayland',
  'kwin_x11',
  'plasmashell',
  'sway',
  'gnome-keyring-d',
  'xdg-desktop-por',
  'xdg-document-po',
  'xdg-permission-',
  'at-spi-bus-laun',
  'at-spi2-registr',
])
/** Interactive shells: a process below one inside the Adea tree was started
 * by the user in an Adea terminal, not by Adea itself. */
const SHELL_NAMES = new Set(['sh', 'bash', 'zsh', 'fish', 'nu', 'pwsh', 'dash', 'ksh', 'tcsh'])

/** The registered worktree whose root contains `cwd` (longest root wins). */
function worktreeForCwd(
  cwd: string | undefined,
  roots: readonly Readonly<{ id: string; root: string }>[]
): string | undefined {
  if (!cwd) return undefined
  let best: { id: string; length: number } | undefined
  for (const { id, root } of roots) {
    const prefix = root.endsWith('/') ? root : `${root}/`
    if (cwd !== root && !cwd.startsWith(prefix)) continue
    if (!best || root.length > best.length) best = { id, length: root.length }
  }
  return best?.id
}

export type ProcessListingRow = Readonly<{
  pid: number
  ppid: number
  uid: number
  /** Resident set size in bytes. */
  residentBytes: number
  cpuSeconds?: number
  startIdentity: string
  executableIdentity: string
}>

const PROCESS_LINE =
  /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+([A-Z][a-z]{2}\s+[A-Z][a-z]{2}\s+\d{1,2}\s+\d{2}:\d{2}:\d{2}\s+\d{4})\s+(.+)$/

/**
 * Parses `ps -axww -o pid=,ppid=,uid=,rss=,time=,lstart=,comm=`. `lstart` is
 * always five whitespace-separated tokens (`Tue Oct  6 09:14:03 2026`) and
 * `comm` is the remainder of the line, so paths with spaces survive. A
 * malformed line is skipped, never guessed.
 */
export function parseProcessListing(stdout: string): ProcessListingRow[] {
  const rows: ProcessListingRow[] = []
  for (const line of stdout.split('\n')) {
    const match = PROCESS_LINE.exec(line)
    if (!match) continue
    const [, pidText, ppidText, uidText, rssText, timeText, start, comm] = match
    const pid = Number(pidText)
    const ppid = Number(ppidText)
    const uid = Number(uidText)
    const rssKiB = Number(rssText)
    if (![pid, ppid, uid, rssKiB].every((value) => Number.isSafeInteger(value) && value >= 0))
      continue
    if (pid === 0) continue
    const executableIdentity = (comm as string).trim()
    if (executableIdentity.length === 0) continue
    const cpuSeconds = parseCpuSeconds(timeText as string)
    rows.push({
      pid,
      ppid,
      uid,
      residentBytes: rssKiB * 1024,
      ...(cpuSeconds !== undefined ? { cpuSeconds } : {}),
      startIdentity: normalizeStartIdentity(start as string),
      executableIdentity,
    })
  }
  return rows
}

/** `lstart` pads single-digit days with a space; identities compare on the
 * whitespace-collapsed form so every observer agrees. */
export function normalizeStartIdentity(text: string): string {
  return text.trim().split(/\s+/).join(' ')
}

/** Parses `ps -axww -o pid=,args=` into a PID → full command line map. */
function parseArgsListing(stdout: string): Map<number, string> {
  const args = new Map<number, string>()
  for (const line of stdout.split('\n')) {
    const match = /^\s*(\d+)\s+(.*)$/.exec(line)
    if (!match) continue
    args.set(Number(match[1]), (match[2] as string).trim())
  }
  return args
}

/** lsof writes a byte it does not call printable as `\xNN`, in the C locale every byte of a
 * non-ASCII letter, and a backslash as `\\`; the path itself holds none of those escapes. */
function lsofPath(text: string): string {
  if (!text.includes('\\')) return text
  const bytes: number[] = []
  const controls: Record<string, number> = { b: 8, t: 9, n: 10, f: 12, r: 13, '\\': 92 }
  for (let index = 0; index < text.length; index += 1) {
    const hex = /^\\x([0-9a-f]{2})/i.exec(text.slice(index, index + 4))?.[1]
    const control = text[index] === '\\' ? controls[text[index + 1] ?? ''] : undefined
    if (hex !== undefined) {
      bytes.push(Number.parseInt(hex, 16))
      index += 3
    } else if (control !== undefined) {
      bytes.push(control)
      index += 1
    } else bytes.push(text.charCodeAt(index)) // Every other byte lsof prints here is ASCII.
  }
  return Buffer.from(bytes).toString('utf8')
}

/** Parses `lsof -a -d cwd -nP -F pn -p <pids>` into a PID → cwd map. */
function parseCwdListing(stdout: string): Map<number, string> {
  const cwd = new Map<number, string>()
  let pid: number | undefined
  for (const line of stdout.split('\n')) {
    if (line.startsWith('p')) {
      const parsed = Number(line.slice(1))
      pid = Number.isSafeInteger(parsed) && parsed > 0 ? parsed : undefined
    } else if (line.startsWith('n') && pid !== undefined && !cwd.has(pid)) {
      cwd.set(pid, lsofPath(line.slice(1)))
    }
  }
  return cwd
}

function bounded(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text
}

function homeRelative(text: string, home: string | undefined): string {
  if (!home || home === '/') return text
  return text.split(home).join('~')
}

const SECRET_FLAG =
  /^--?[\w.-]*(token|password|passwd|secret|api[-_]?key|apikey|auth|credential|key)s?$/i
const SECRET_ASSIGNMENT =
  /^([\w.-]*(token|password|passwd|secret|api[-_]?key|apikey|auth|credential|key)s?)=.+$/i

/**
 * Redacts a command line for display: home becomes `~`, values that follow
 * a secret-looking flag or sit in a secret-looking assignment are masked, and
 * the result is truncated to 160 characters. The preview is display-only and
 * never becomes an event payload or telemetry.
 */
export function redactCommand(command: string, home: string | undefined): string {
  const tokens = homeRelative(command, home).split(/\s+/).filter(Boolean)
  const out: string[] = []
  let maskNext = false
  for (const token of tokens) {
    if (maskNext) {
      out.push('••••')
      maskNext = false
      continue
    }
    const assignment = SECRET_ASSIGNMENT.exec(token)
    if (assignment) {
      out.push(`${assignment[1]}=••••`)
      continue
    }
    out.push(token)
    if (SECRET_FLAG.test(token)) maskNext = true
  }
  return bounded(out.join(' '), COMMAND_PREVIEW_MAX)
}

function displayLabel(executableIdentity: string): string {
  const name = basename(executableIdentity) || executableIdentity
  return bounded(name, LABEL_MAX)
}

/** A versioned install, `<tool>/versions/<version>`: Claude Code's native binary is
 * `~/.local/share/claude/versions/2.1.337`, whose basename names no tool. */
const VERSIONED_INSTALL = /(?:^|[/\\])([^/\\]+)[/\\]versions[/\\]v?\d[^/\\]*$/

/** The names a path can be known by: its basename, and the tool of a versioned install. */
function executableNames(path: string): string[] {
  const tool = VERSIONED_INSTALL.exec(path)?.[1]
  return tool ? [basename(path), tool] : [basename(path)]
}

/** Matches a process against the enabled harness executables. A shim such as
 * `node /opt/homebrew/bin/claude` matches on its first script argument, and a versioned
 * install such as `~/.local/share/claude/versions/2.1.337` on its tool's folder. */
export function harnessFor(
  row: Pick<ProcessListingRow, 'executableIdentity'>,
  args: string | undefined,
  enabled: readonly string[]
): string | undefined {
  const names = new Set<string>(executableNames(row.executableIdentity))
  const argv = (args ?? '').split(/\s+/).filter(Boolean)
  for (const token of argv.slice(0, 2)) for (const name of executableNames(token)) names.add(name)
  for (const harness of enabled) {
    const executables = HARNESS_EXECUTABLES[harness]
    if (executables?.some((name) => names.has(name))) return harness
  }
  return undefined
}

/** Detects an app driven by automation from proof the process carries itself:
 * its executable name or its automation command-line flags. */
export function automationLabel(
  row: Pick<ProcessListingRow, 'executableIdentity'>,
  args: string | undefined
): string | undefined {
  const exe = row.executableIdentity
  if (exe.includes('Chrome for Testing')) return 'Chrome for Testing'
  if (/\/Simulator\.app\//.test(exe)) return 'Simulator'
  const argv = args ?? ''
  if (
    /(^|\s)--(enable-automation|remote-debugging-port(=\S+)?|remote-debugging-pipe)(\s|$)/.test(
      argv
    )
  ) {
    return /chromium/i.test(exe) ? 'Chromium automation' : 'Browser automation'
  }
  return undefined
}

/** Matches an executable basename or app name against a protected entry.
 * An entry ending in `*` is a prefix (`com.docker.*`). */
function matchesProtectedEntry(name: string, entry: string): boolean {
  if (entry.endsWith('*')) return name.startsWith(entry.slice(0, -1))
  return name === entry
}

export type ProtectionContext = Readonly<{
  selfUid: number
  /** The Adea shell, its descendants, and its ancestors. */
  adeaPids: ReadonlySet<number>
  protectedExecutables: readonly string[]
}>

export function protectionFor(
  row: Pick<ProcessListingRow, 'pid' | 'uid' | 'executableIdentity'>,
  context: ProtectionContext
): ForeignProcessProtection {
  if (row.uid !== context.selfUid) return 'other_user'
  const name = basename(row.executableIdentity)
  if (
    row.pid <= 1 ||
    context.adeaPids.has(row.pid) ||
    SYSTEM_NAMES.has(name) ||
    SYSTEM_PATH_PREFIXES.some((prefix) => row.executableIdentity.startsWith(prefix))
  )
    return 'system'
  const appName = /\/([^/]+)\.app\//.exec(row.executableIdentity)?.[1]
  if (
    context.protectedExecutables.some(
      (entry) =>
        matchesProtectedEntry(name, entry) ||
        (appName !== undefined && matchesProtectedEntry(appName, entry))
    )
  )
    return 'protected_list'
  return 'none'
}

function cpuKey(row: Pick<ProcessListingRow, 'pid' | 'startIdentity'>): string {
  return `${row.pid} ${row.startIdentity}`
}

function foreignProcessId(
  row: Pick<ProcessListingRow, 'pid' | 'startIdentity' | 'executableIdentity'>
): string {
  const digest = createHash('sha256')
    .update(`${row.pid}\u0000${row.startIdentity}\u0000${row.executableIdentity}`)
    .digest('hex')
  return `fp-${digest.slice(0, 32)}`
}

/** Evenly spaced points over the window, at most `count` of them. */
export function downsample<T>(points: readonly T[], count: number): T[] {
  if (points.length <= count) return [...points]
  const out: T[] = []
  for (let index = 0; index < count; index += 1) {
    out.push(points[Math.round((index * (points.length - 1)) / (count - 1))] as T)
  }
  return out
}

/** A child of a foreign row, captured so the stop path can re-prove it. */
export type ForeignMember = Readonly<{
  pid: number
  uid: number
  startIdentity: string
  executableIdentity: string
}>

/** The latest observation of one foreign row plus what the stop path needs. */
type ForeignObservation = Readonly<{
  record: ForeignProcessRecord
  root: ForeignMember
  /** Descendants, deepest first, so the stop path signals children first. */
  members: readonly ForeignMember[]
}>

export type MachineStats = Readonly<{
  memoryTotalBytes?: number
  memoryFreeBytes?: number
  /** Cumulative CPU times across all cores (any unit, deltas are used). */
  cpuTimes?: Readonly<{ idle: number; total: number }>
  disk?: Readonly<{ freeBytes: number; totalBytes: number }>
}>

/**
 * The memory a Mac could still give out, from `vm_stat`: everything but app memory, wired pages and
 * the compressor, which is what Activity Monitor calls used. `freemem()` counts only wholly empty
 * pages there, and macOS fills those with file caches, so a healthy Mac read as 95 percent full.
 */
export function parseVmStatFree(stdout: string, totalBytes: number): number | undefined {
  const pageSize = Number(/page size of (\d+) bytes/.exec(stdout)?.[1])
  const pages = (name: string) => {
    const count = new RegExp(`^"?${name}"?:\\s+(\\d+)\\.?\\s*$`, 'm').exec(stdout)?.[1]
    return count === undefined ? Number.NaN : Number(count)
  }
  const app = Math.max(0, pages('Anonymous pages') - pages('Pages purgeable'))
  const used = (app + pages('Pages wired down') + pages('Pages occupied by compressor')) * pageSize
  return Number.isFinite(used) && used > 0 && used <= totalBytes ? totalBytes - used : undefined
}

/** What `readMachineStats` cannot read on a Mac; undefined elsewhere, or when it is not known. */
export async function readMacMemoryFree(
  run: CappedCommandRunner = createCappedCommandRunner({ timeoutMs: 2_000 }),
  platform: NodeJS.Platform = process.platform
): Promise<number | undefined> {
  if (platform !== 'darwin') return undefined
  const result = await run(['/usr/bin/vm_stat'])
  return completed(result) ? parseVmStatFree(result.stdout, totalmem()) : undefined
}

export function readMachineStats(root: string): MachineStats {
  let idle = 0
  let total = 0
  for (const cpu of cpus()) {
    const times = cpu.times
    idle += times.idle
    total += times.user + times.nice + times.sys + times.idle + times.irq
  }
  let disk: MachineStats['disk']
  try {
    const stats = statfsSync(root)
    disk = { freeBytes: stats.bavail * stats.bsize, totalBytes: stats.blocks * stats.bsize }
  } catch {
    disk = undefined
  }
  return {
    memoryTotalBytes: totalmem(),
    memoryFreeBytes: freemem(),
    ...(total > 0 ? { cpuTimes: { idle, total } } : {}),
    ...(disk ? { disk } : {}),
  }
}

export type MachineInventoryInput = Readonly<{
  run: CappedCommandRunner
  preferences: () => ResourcePreferences
  /** Live PIDs of Adea-proven launches. They are never foreign; descendants
   * that run under a shell in an Adea terminal are listed (no launch record
   * proves them), everything else in the Adea tree stays excluded. */
  ownedPids: () => ReadonlySet<number>
  /** Registered worktree roots, so a row's working directory names its worktree. */
  worktreeRoots?: () => readonly Readonly<{ id: string; root: string }>[]
  selfPid?: number
  selfUid?: number
  home?: string
  machineStats?: () => MachineStats
  /** Per-process memory without shared pages (./process-footprint.ts). Undefined for a PID
   * means that process is measured by its resident bytes. Defaults to the macOS reader. */
  footprint?: FootprintReader | null
  /** Live Adea terminals Herdr Core keeps for another workspace or account on this device. */
  otherWorkspaceTerminals?: () => number | undefined
  /** Program PIDs of the live Adea terminals. Herdr Core keeps them outside the shell's own
   * process tree once the app has restarted; they and the Core processes above them are Adea's. */
  terminalPids?: () => readonly number[]
  now?: () => number
}>

type MachineObservation = Readonly<{
  foreign: readonly ForeignProcessRecord[]
  machine: MachineResourceSummary
}>

export type MachineInventory = Readonly<{
  /** One bounded pull. Returns undefined fields rather than fabricated ones. */
  observe(): Promise<MachineObservation>
  /** The latest observation of a foreign row, for the stop path. */
  lookup(id: string): ForeignObservation | undefined
  /** Re-evaluates protection for a live identity against current preferences. */
  protection(member: ForeignMember): ForeignProcessProtection
}>

type HistoryPoint = { at: number; bytes: number }

export function createMachineInventory(input: MachineInventoryInput): MachineInventory {
  const now = input.now ?? Date.now
  const selfPid = input.selfPid ?? machinePid()
  const selfUid = input.selfUid ?? process.getuid?.() ?? -1
  const home = input.home ?? homedir()
  const machineStats =
    input.machineStats ??
    (async () => {
      const memoryFreeBytes = await readMacMemoryFree(input.run)
      const stats = readMachineStats(home)
      return memoryFreeBytes === undefined ? stats : { ...stats, memoryFreeBytes }
    })
  const footprint = input.footprint === null ? undefined : (input.footprint ?? macFootprintReader())

  let pulls = 0
  const generations = new Map<string, number>()
  const history = new Map<string, HistoryPoint[]>()
  /** Every process's CPU seconds at one earlier pull, per process: a row's tree changes from
   * pull to pull, so its sum then is no baseline for its sum now. */
  let cpuBaseline: { at: number; seconds: Map<string, number | undefined> } | undefined
  const cwdCache = new Map<string, string | null>()
  let listenerCache: { at: number; byPid: Map<number, number[]> | undefined } | undefined
  let latest = new Map<string, ForeignObservation>()
  let previousCpuTimes: MachineStats['cpuTimes']
  let adeaPids: ReadonlySet<number> = new Set([selfPid])

  async function listeners(prefs: ResourcePreferences): Promise<Map<number, number[]> | undefined> {
    const interval = Math.max(MIN_LISTENER_SCAN_INTERVAL_MS, prefs.sampling.visibleSeconds * 1000)
    if (listenerCache && now() - listenerCache.at < interval) return listenerCache.byPid
    const result = await input.run(['lsof', '-nP', '-iTCP', '-sTCP:LISTEN', '-F', 'pcn'])
    // lsof exits 1 when nothing matches; that is an empty, truthful answer.
    const trustworthy =
      !result.timedOut &&
      !result.truncated &&
      !result.spawnFailed &&
      (result.exitCode === 0 || (result.exitCode === 1 && result.stdout.trim() === ''))
    let byPid: Map<number, number[]> | undefined
    const discovered = trustworthy
      ? parseLsofOutput(result.stdout, { distinguishProcesses: true })
      : undefined
    if (discovered) {
      byPid = new Map()
      for (const service of discovered) {
        if (service.pid === null) continue
        if (service.port < prefs.portRange.from || service.port > prefs.portRange.to) continue
        const ports = byPid.get(service.pid) ?? []
        if (ports.length < 64) ports.push(service.port)
        byPid.set(service.pid, ports)
      }
    }
    listenerCache = { at: now(), byPid }
    return byPid
  }

  async function summary(): Promise<MachineResourceSummary> {
    const stats = await machineStats()
    let cpuPercent: number | undefined
    if (stats.cpuTimes && previousCpuTimes) {
      const total = stats.cpuTimes.total - previousCpuTimes.total
      const idle = stats.cpuTimes.idle - previousCpuTimes.idle
      if (total > 0) cpuPercent = Math.min(100, Math.max(0, ((total - idle) / total) * 100))
    }
    previousCpuTimes = stats.cpuTimes
    const used =
      stats.memoryTotalBytes !== undefined && stats.memoryFreeBytes !== undefined
        ? Math.max(0, stats.memoryTotalBytes - stats.memoryFreeBytes)
        : undefined
    return {
      ...(stats.memoryTotalBytes !== undefined
        ? { memoryTotalBytes: String(Math.floor(stats.memoryTotalBytes)) }
        : {}),
      ...(used !== undefined ? { memoryUsedBytes: String(Math.floor(used)) } : {}),
      ...(cpuPercent !== undefined ? { cpuPercent } : {}),
      ...(stats.disk
        ? {
            diskFreeBytes: String(Math.floor(stats.disk.freeBytes)),
            diskTotalBytes: String(Math.floor(stats.disk.totalBytes)),
          }
        : {}),
      observedAt: new Date(now()).toISOString(),
    }
  }

  async function cwdFor(pids: readonly number[]): Promise<Map<number, string>> {
    if (pids.length === 0) return new Map()
    const result = await input.run([
      'lsof',
      '-a',
      '-d',
      'cwd',
      '-nP',
      '-F',
      'pn',
      '-p',
      pids.join(','),
    ])
    if (result.timedOut || result.truncated || result.spawnFailed) return new Map()
    return parseCwdListing(result.stdout)
  }

  async function observe(): Promise<MachineObservation> {
    const prefs = input.preferences()
    const machine = await summary()
    if (prefs.coverage !== 'machine') {
      latest = new Map()
      return { foreign: [], machine }
    }
    pulls += 1
    const listing = await input.run([
      'ps',
      '-axww',
      '-o',
      'pid=,ppid=,uid=,rss=,time=,lstart=,comm=',
    ])
    if (!completed(listing)) {
      // An incomplete listing proves nothing about which processes exist.
      latest = new Map()
      return { foreign: [], machine }
    }
    const rows = parseProcessListing(listing.stdout)
    const argsResult = await input.run(['ps', '-axww', '-o', 'pid=,args='])
    const args = completed(argsResult)
      ? parseArgsListing(argsResult.stdout)
      : new Map<number, string>()
    const listening = await listeners(prefs)

    const byPid = new Map(rows.map((row) => [row.pid, row]))
    // Two servers may hold one port (one on IPv4, one on IPv6) and both are listed. A worker that
    // shares the socket of a process above it is not a server of its own: its port stays there.
    const listenerPorts = listening && new Map<number, number[]>()
    for (const [pid, ports] of listening ?? []) {
      let own = ports
      for (
        let parent = byPid.get(byPid.get(pid)?.ppid ?? -1), hops = 0;
        parent && own.length > 0 && hops < MAX_ATTRIBUTION_HOPS;
        hops += 1
      ) {
        const held = listening?.get(parent.pid)
        if (held) own = own.filter((port) => !held.includes(port))
        parent = byPid.get(parent.ppid)
      }
      if (own.length > 0) listenerPorts?.set(pid, own)
    }
    const children = new Map<number, number[]>()
    for (const row of rows) {
      if (row.ppid === row.pid) continue
      const list = children.get(row.ppid) ?? []
      list.push(row.pid)
      children.set(row.ppid, list)
    }
    const descendants = (root: number): number[] => {
      const out: number[] = []
      const stack = [...(children.get(root) ?? [])]
      while (stack.length > 0 && out.length < 4096) {
        const pid = stack.pop() as number
        out.push(pid)
        stack.push(...(children.get(pid) ?? []))
      }
      return out
    }

    // The Adea tree: the shell, everything it or a proven launch started.
    // Inside it, a process below an interactive shell was started by the user
    // in an Adea terminal and is listed; the rest (helpers, sidecars, the
    // shells themselves) is Adea's own and stays excluded.
    const owned = new Set(input.ownedPids())
    const adeaTree = new Set<number>([selfPid, ...descendants(selfPid)])
    for (const pid of owned) {
      adeaTree.add(pid)
      for (const child of descendants(pid)) adeaTree.add(child)
    }
    // Core outlives the app, so after a restart it and every terminal it holds hang off PID 1.
    // They are still Adea's: nobody may be offered to stop them as someone else's process.
    const ownTree = new Set(adeaTree)
    for (const terminalPid of input.terminalPids?.() ?? []) {
      let core: number | undefined
      for (
        let parent = byPid.get(byPid.get(terminalPid)?.ppid ?? -1);
        parent && parent.pid !== core && basename(parent.executableIdentity) === 'herdr-core';
        parent = byPid.get(parent.ppid)
      )
        core = parent.pid
      if (core === undefined || ownTree.has(core)) continue
      ownTree.add(core)
      for (const child of descendants(core)) ownTree.add(child)
    }
    const inAdeaTerminal = new Set<number>()
    for (const pid of ownTree) {
      if (pid === selfPid || owned.has(pid)) continue
      for (
        let cursor = byPid.get(byPid.get(pid)?.ppid ?? -1), hops = 0;
        cursor && hops < 64 && ownTree.has(cursor.pid);
        hops += 1
      ) {
        if (SHELL_NAMES.has(basename(cursor.executableIdentity).replace(/^-/, ''))) {
          inAdeaTerminal.add(pid)
          break
        }
        if (cursor.pid === selfPid || owned.has(cursor.pid)) break
        cursor = byPid.get(cursor.ppid)
      }
    }
    const adea = new Set<number>([...ownTree].filter((pid) => !inAdeaTerminal.has(pid)))
    // Each process's memory: its physical footprint where the OS reports it (RSS counts the pages
    // every Chromium and Bun process shares once per process, so a sum of RSS over the tree reads
    // high), its resident bytes otherwise. Read once per process per pull.
    let measuredByFootprint = 0
    let measuredByResident = 0
    const memory = new Map<number, number>()
    const memoryOf = (pid: number): number => {
      const known = memory.get(pid)
      if (known !== undefined) return known
      const row = byPid.get(pid)
      let bytes = 0
      if (row) {
        const measured = row.uid === selfUid ? footprint?.(pid) : undefined
        if (measured !== undefined) measuredByFootprint += 1
        else measuredByResident += 1
        bytes = measured ?? row.residentBytes
      }
      memory.set(pid, bytes)
      return bytes
    }
    // What ADEA uses: its whole tree, terminals included (the overview counts
    // what runs in an ADEA terminal as ADEA's), never its launcher ancestors,
    // split by what each process is for.
    const adeaMemory = summarizeAdeaMemory(
      classifyAdeaTree({
        selfPid,
        tree: new Set([...adeaTree].filter((pid) => byPid.has(pid))),
        byPid: new Map(
          [...adeaTree].flatMap((pid) => {
            const row = byPid.get(pid)
            return row ? [[pid, { ...row, args: args.get(pid) }] as const] : []
          })
        ),
        owned,
        inTerminal: inAdeaTerminal,
        shells: SHELL_NAMES,
        isAgent: (process) => harnessFor(process, process.args, ALL_HARNESSES) !== undefined,
      }),
      memoryOf
    )
    const adeaMemoryMeasure: MachineResourceSummary['adeaMemoryMeasure'] =
      measuredByResident === 0 ? 'footprint' : measuredByFootprint === 0 ? 'resident' : 'mixed'
    for (
      let pid = byPid.get(selfPid)?.ppid, hops = 0;
      pid !== undefined && pid > 0 && hops < 64;
      hops += 1
    ) {
      adea.add(pid)
      pid = byPid.get(pid)?.ppid
    }
    adeaPids = adea
    const excluded = (pid: number) => ownTree.has(pid) && !inAdeaTerminal.has(pid)

    const context: ProtectionContext = {
      selfUid,
      adeaPids: adea,
      protectedExecutables: prefs.protectedExecutables,
    }

    // Candidate roots: listeners, automation apps (tree tops only), then the
    // largest remaining Adea-user processes.
    const emitted = new Set<number>()
    if (listenerPorts) {
      for (const pid of listenerPorts.keys()) if (byPid.has(pid) && !excluded(pid)) emitted.add(pid)
    }
    const automation = new Map<number, string>()
    if (prefs.includeAutomationApps) {
      for (const row of rows) {
        if (excluded(row.pid)) continue
        const label = automationLabel(row, args.get(row.pid))
        if (!label) continue
        const parent = byPid.get(row.ppid)
        if (parent && automationLabel(parent, args.get(parent.pid))) continue
        automation.set(row.pid, label)
        emitted.add(row.pid)
      }
    }
    const covered = new Set<number>()
    for (const pid of emitted) for (const child of descendants(pid)) covered.add(child)
    const largest = rows
      .filter(
        (row) =>
          row.uid === selfUid &&
          !emitted.has(row.pid) &&
          !covered.has(row.pid) &&
          !excluded(row.pid) &&
          !adea.has(row.pid)
      )
      .toSorted((left, right) => right.residentBytes - left.residentBytes)
      .slice(0, MAX_LARGEST_FOREIGN_ROWS)
    for (const row of largest) emitted.add(row.pid)

    const worktreeRoots = input.worktreeRoots?.() ?? []
    const roots = [...emitted].slice(0, MAX_FOREIGN_ROWS)
    const rootSet = new Set(roots)
    const at = now()

    const newCwdPids = roots.filter((pid) => {
      const row = byPid.get(pid) as ProcessListingRow
      return !cwdCache.has(foreignProcessId(row))
    })
    const cwd = await cwdFor(newCwdPids)
    for (const pid of newCwdPids) {
      const row = byPid.get(pid) as ProcessListingRow
      cwdCache.set(foreignProcessId(row), cwd.get(pid) ?? null)
    }

    const keepCpu =
      cpuBaseline !== undefined && at >= cpuBaseline.at && at - cpuBaseline.at < MIN_CPU_INTERVAL_MS
    const next = new Map<string, ForeignObservation>()
    const records: ForeignProcessRecord[] = []
    for (const pid of roots) {
      const row = byPid.get(pid) as ProcessListingRow
      const id = foreignProcessId(row)
      if (!generations.has(id)) generations.set(id, pulls)
      // The tree folds in descendants that are not themselves listed rows.
      const tree: ProcessListingRow[] = []
      const stack = [...(children.get(pid) ?? [])]
      while (stack.length > 0 && tree.length < 4096) {
        const childPid = stack.pop() as number
        if (rootSet.has(childPid)) continue
        const child = byPid.get(childPid)
        if (!child) continue
        tree.push(child)
        stack.push(...(children.get(childPid) ?? []))
      }
      const treeBytes = tree.reduce((sum, child) => sum + memoryOf(child.pid), memoryOf(row.pid))

      let cpuPercent = keepCpu ? latest.get(id)?.record.cpuPercent : undefined
      if (!keepCpu && cpuBaseline && at > cpuBaseline.at && cpuBaseline.seconds.has(cpuKey(row))) {
        let used: number | undefined = 0
        for (const member of [row, ...tree]) {
          // A process the baseline has not seen started since: all its time is new.
          const before = cpuBaseline.seconds.has(cpuKey(member))
            ? cpuBaseline.seconds.get(cpuKey(member))
            : 0
          if (member.cpuSeconds === undefined || before === undefined) {
            used = undefined
            break
          }
          used += Math.max(0, member.cpuSeconds - before)
        }
        if (used !== undefined) cpuPercent = (used / ((at - cpuBaseline.at) / 1000)) * 100
      }

      const points = (history.get(id) ?? []).filter(
        (point) => at - point.at <= FOREIGN_HISTORY_WINDOW_MS
      )
      points.push({ at, bytes: treeBytes })
      history.set(id, points)

      let attribution: ForeignProcessAttribution = { kind: 'unknown' }
      const automationName = automation.get(pid)
      if (automationName) attribution = { kind: 'automation', label: automationName }
      else {
        for (
          let cursor: ProcessListingRow | undefined = row, hops = 0;
          cursor && hops <= MAX_ATTRIBUTION_HOPS;
          hops += 1
        ) {
          const harness = harnessFor(cursor, args.get(cursor.pid), prefs.recognizedHarnesses)
          if (harness) {
            attribution = { kind: 'harness', harness }
            break
          }
          cursor = cursor.ppid !== cursor.pid ? byPid.get(cursor.ppid) : undefined
        }
        if (attribution.kind === 'unknown' && inAdeaTerminal.has(pid))
          attribution = { kind: 'adea_terminal' }
      }

      const protection = protectionFor(row, context)
      const command = args.get(pid)
      const cwdText = cwdCache.get(id) ?? undefined
      const worktreeId = worktreeForCwd(cwdText, worktreeRoots)
      const record: ForeignProcessRecord = {
        id,
        observationGeneration: generations.get(id) as number,
        pid,
        startIdentity: row.startIdentity,
        executableIdentity: bounded(row.executableIdentity, 1024),
        label: displayLabel(row.executableIdentity),
        ...(command ? { commandPreview: redactCommand(command, home) } : {}),
        ...(cwdText ? { cwdLabel: bounded(homeRelative(cwdText, home), COMMAND_PREVIEW_MAX) } : {}),
        ...(worktreeId !== undefined ? { worktreeId } : {}),
        attribution,
        ...(inAdeaTerminal.has(pid) ? { adeaTerminal: true as const } : {}),
        listeningPorts: [...(listenerPorts?.get(pid) ?? [])].toSorted((a, b) => a - b),
        childCount: tree.length,
        residentBytes: String(treeBytes),
        ...(cpuPercent !== undefined ? { cpuPercent } : {}),
        residentHistory: downsample(points, FOREIGN_HISTORY_POINTS).map((point) =>
          String(point.bytes)
        ),
        protection,
        stoppable: protection === 'none' && row.uid === selfUid,
        observedAt: new Date(at).toISOString(),
      }
      records.push(record)
      const memberOf = (member: ProcessListingRow): ForeignMember => ({
        pid: member.pid,
        uid: member.uid,
        startIdentity: member.startIdentity,
        executableIdentity: member.executableIdentity,
      })
      next.set(id, {
        record,
        root: memberOf(row),
        // `tree` is in discovery order (parents before children); reversing
        // it puts the deepest descendants first.
        members: tree.map(memberOf).toReversed(),
      })
    }

    // Forget rows that disappeared so history and caches stay bounded.
    for (const id of history.keys()) if (!next.has(id)) history.delete(id)
    for (const id of cwdCache.keys()) if (!next.has(id)) cwdCache.delete(id)
    for (const id of generations.keys()) if (!next.has(id)) generations.delete(id)
    if (!keepCpu)
      cpuBaseline = { at, seconds: new Map(rows.map((row) => [cpuKey(row), row.cpuSeconds])) }
    latest = next

    let otherWorkspaceTerminals: number | undefined
    try {
      otherWorkspaceTerminals = input.otherWorkspaceTerminals?.()
    } catch {
      otherWorkspaceTerminals = undefined
    }
    records.sort((left, right) => {
      const ports = Number(right.listeningPorts.length > 0) - Number(left.listeningPorts.length > 0)
      if (ports !== 0) return ports
      return Number(right.residentBytes ?? 0) - Number(left.residentBytes ?? 0)
    })
    return {
      foreign: records,
      machine: {
        ...machine,
        adeaResidentBytes: String(adeaMemory.totalBytes),
        adeaAppBytes: String(adeaMemory.appBytes),
        adeaComponents: adeaMemory.components,
        adeaMemoryMeasure,
        ...(otherWorkspaceTerminals !== undefined && otherWorkspaceTerminals > 0
          ? { otherWorkspaceTerminals }
          : {}),
      },
    }
  }

  return Object.freeze({
    observe,
    lookup: (id: string) => latest.get(id),
    protection: (member: ForeignMember) =>
      protectionFor(member, {
        selfUid,
        adeaPids,
        protectedExecutables: input.preferences().protectedExecutables,
      }),
  })
}
