// Pi hosts left on a store by builds that never recorded their instance (adea #1961).
// Inspection is deliberately three-state: an incomplete process listing must not look like an
// empty store, because a host from an older build may still be attached to its shell.
import { statSync } from 'node:fs'
import { basename, join } from 'node:path'

/** The SQLite file a Local Control Plane keeps under its data directory. */
export const PI_HOST_STORE_FILE = 'control-plane.sqlite'

export type LegacyPiHost = Readonly<{ pid: number; port: number; instanceId: string }>

export type LegacyPiHostHolder = Readonly<{
  pid: number
  relation: 'active' | 'orphan' | 'unknown'
  ports: readonly number[]
}>

export type LegacyStoreInspection =
  | Readonly<{ status: 'clear' }>
  | Readonly<{ status: 'holders'; holders: readonly LegacyPiHostHolder[] }>
  | Readonly<{
      status: 'unavailable'
      reason:
        | 'unsupported_platform'
        | 'store_inspection_failed'
        | 'lsof_unavailable'
        | 'lsof_failed'
    }>

/** Runs read-only process inspection commands. A missing binary throws. */
export type LegacyHostCommand = (argv: string[]) => Readonly<{
  code: number
  stdout: string
  stderr?: string
}>

type StorePresence = 'present' | 'absent' | 'unavailable'
type LegacyStorePresence = (storePath: string) => StorePresence

function defaultCommand(argv: string[]): { code: number; stdout: string; stderr: string } {
  const result = Bun.spawnSync(argv, { stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' })
  return {
    code: result.exitCode ?? 1,
    stdout: result.stdout?.toString() ?? '',
    stderr: result.stderr?.toString() ?? '',
  }
}

function defaultStorePresence(storePath: string): StorePresence {
  try {
    statSync(storePath)
    return 'present'
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 'absent'
    return 'unavailable'
  }
}

/** `lsof -F p` output: a complete `p<pid>` record per process, newline terminated. */
export function parseLsofPids(stdout: string): number[] | undefined {
  if (!stdout.endsWith('\n')) return undefined
  const records = stdout.slice(0, -1).split('\n')
  if (records.length === 0 || records.some((record) => !/^p\d+$/.test(record))) return undefined

  const pids = new Set<number>()
  for (const record of records) {
    const match = /^p(\d+)$/.exec(record)
    if (!match) return undefined
    const pid = Number(match[1])
    if (!Number.isSafeInteger(pid) || pid < 1) return undefined
    pids.add(pid)
  }
  return [...pids]
}

/** `lsof -F n` listener names: loopback IPv4/IPv6 ports only. */
export function parseLoopbackPorts(stdout: string): number[] {
  const ports = new Set<number>()
  for (const line of stdout.split('\n')) {
    const match = /^n(?:127\.0\.0\.1|\[::1\]|localhost):(\d+)$/.exec(line.trim())
    if (!match) continue
    const port = Number(match[1])
    if (port > 0 && port < 65536) ports.add(port)
  }
  return [...ports]
}

/** `ps -o ppid=,args=` for one pid: the parent pid and the full command line. */
export function parsePsLine(stdout: string): { ppid: number; args: string } | undefined {
  const match = /^\s*(\d+)\s+(.+?)\s*$/.exec(stdout.split('\n')[0] ?? '')
  if (!match) return undefined
  return { ppid: Number(match[1]), args: match[2]! }
}

function unavailable(
  reason: Extract<LegacyStoreInspection, { status: 'unavailable' }>['reason']
): LegacyStoreInspection {
  return { status: 'unavailable', reason }
}

/**
 * Enumerates every process holding this store. Only a successfully empty listing is clear.
 * Unknown holders block launch; only an orphan with the pinned bundle command and verified
 * loopback /health identity is eligible for SIGTERM in the host supervisor.
 */
export function findLegacyPiHostCandidates(
  input: Readonly<{
    dataDir: string
    /** The pinned bundle's path; a host's command line must end with its file name. */
    bundlePath: string
    /** PIDs that are not signalable; if listed, they still block startup as unknown holders. */
    excludePids?: readonly number[]
    command?: LegacyHostCommand
    storePresence?: LegacyStorePresence
    platform?: NodeJS.Platform
  }>
): LegacyStoreInspection {
  const store = join(input.dataDir, PI_HOST_STORE_FILE)
  let presence: StorePresence
  try {
    presence = (input.storePresence ?? defaultStorePresence)(store)
  } catch {
    return unavailable('store_inspection_failed')
  }
  if (presence === 'unavailable') return unavailable('store_inspection_failed')
  // A file that does not exist cannot have an open handle at this snapshot. An older host can
  // still create/open it immediately after this check; startup documents and retains that race.
  if (presence === 'absent') return { status: 'clear' }

  const platform = input.platform ?? process.platform
  if (platform !== 'darwin' && platform !== 'linux') return unavailable('unsupported_platform')

  const command = input.command ?? defaultCommand
  const bundleName = basename(input.bundlePath)
  if (!bundleName) return unavailable('store_inspection_failed')
  const excluded = new Set(input.excludePids ?? [])
  excluded.add(process.pid)

  let holders: number[]
  try {
    const result = command(['lsof', '-n', '-P', '-F', 'p', '--', store])
    const stderr = result.stderr?.trim() ?? ''
    // lsof reports a genuinely empty file listing as exit 1 with no diagnostics. Any diagnostic,
    // other exit code, or malformed output makes the snapshot unavailable rather than clear.
    if (result.code === 1 && result.stdout === '' && !stderr) return { status: 'clear' }
    if (result.code !== 0 || stderr) return unavailable('lsof_failed')
    const pids = parseLsofPids(result.stdout)
    if (!pids || pids.length === 0) return unavailable('lsof_failed')
    holders = pids
  } catch {
    return unavailable('lsof_unavailable')
  }

  const found: LegacyPiHostHolder[] = []
  for (const pid of holders) {
    if (excluded.has(pid)) {
      found.push({ pid, relation: 'unknown', ports: [] })
      continue
    }
    let ps: Readonly<{ code: number; stdout: string; stderr?: string }>
    try {
      ps = command(['ps', '-ww', '-o', 'ppid=,args=', '-p', String(pid)])
    } catch {
      found.push({ pid, relation: 'unknown', ports: [] })
      continue
    }
    const line = ps.code === 0 && !ps.stderr?.trim() ? parsePsLine(ps.stdout) : undefined
    if (!line) {
      found.push({ pid, relation: 'unknown', ports: [] })
      continue
    }

    // A holder with any other or unreadably different command stays unknown. This intentionally
    // prefers a temporary availability hold to treating a mixed-version host as an empty store.
    if (!line.args.endsWith(`/${bundleName}`)) {
      found.push({ pid, relation: 'unknown', ports: [] })
      continue
    }
    if (line.ppid !== 1) {
      found.push({ pid, relation: 'active', ports: [] })
      continue
    }

    try {
      const listen = command([
        'lsof',
        '-n',
        '-P',
        '-a',
        '-p',
        String(pid),
        '-iTCP',
        '-sTCP:LISTEN',
        '-F',
        'n',
      ])
      if (listen.stderr?.trim()) {
        found.push({ pid, relation: 'unknown', ports: [] })
      } else if (listen.code === 0) {
        found.push({ pid, relation: 'orphan', ports: parseLoopbackPorts(listen.stdout) })
      } else if (listen.code === 1 && !listen.stdout.trim()) {
        // The process identity and orphan relationship are known, but with no listener it cannot
        // pass the independent /health check and therefore cannot be signalled.
        found.push({ pid, relation: 'orphan', ports: [] })
      } else {
        found.push({ pid, relation: 'unknown', ports: [] })
      }
    } catch {
      found.push({ pid, relation: 'unknown', ports: [] })
    }
  }
  return found.length > 0 ? { status: 'holders', holders: found } : { status: 'clear' }
}

/** Check 4: keeps only candidates whose loopback port answers /health as a Pi host. */
export async function confirmLegacyPiHosts(
  candidates: readonly LegacyPiHostHolder[],
  doFetch: typeof fetch,
  timeoutMs = 2_000
): Promise<LegacyPiHost[]> {
  const confirmed: LegacyPiHost[] = []
  for (const candidate of candidates) {
    if (candidate.relation !== 'orphan') continue
    for (const port of candidate.ports) {
      const instanceId = await healthInstanceId(doFetch, port, timeoutMs)
      if (instanceId) {
        confirmed.push({ pid: candidate.pid, port, instanceId })
        break
      }
    }
  }
  return confirmed
}

/** The instance id a Pi host's GET /health reports on this loopback port, if it is one. */
export async function healthInstanceId(
  doFetch: typeof fetch,
  port: number,
  timeoutMs: number
): Promise<string | undefined> {
  try {
    const response = await doFetch(`http://127.0.0.1:${port}/health`, {
      redirect: 'manual',
      signal: AbortSignal.timeout(timeoutMs),
    })
    if (response.status !== 200) {
      await response.arrayBuffer().catch(() => undefined)
      return undefined
    }
    const body = (await response.json()) as { metadata?: { instanceId?: unknown } }
    const instanceId = body?.metadata?.instanceId
    return typeof instanceId === 'string' && instanceId.length > 0 && instanceId.length <= 128
      ? instanceId
      : undefined
  } catch {
    return undefined
  }
}
