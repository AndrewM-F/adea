// Pi hosts left on a store by builds that never recorded their instance (adea #1961).
//
// Builds before #1962 started the host with no INSTANCE_ID record and no parent guard, so a quit
// through the OS, or an in-place update that swapped the app bundle under a running shell, left the
// host running reparented to launchd. The owner record (`<store>.owner.json`) cannot name those
// hosts, so they would keep writing to the same store as the host this shell starts.
//
// A process is treated as such a host, and only then signalled, when ALL of these hold:
//   1. it has this exact store file open (`<dataDir>/control-plane.sqlite`, via lsof);
//   2. its parent is gone (PPID 1): a host whose shell is still running is never touched;
//   3. its command line runs a Pi host bundle (it ends with the pinned bundle's file name);
//   4. it listens on loopback and that port's GET /health answers 200 with a Pi host instance id.
// Anything short of that is left alone. No pid record, name match or port alone is evidence.
import { basename, join } from 'node:path'

/** The SQLite file a Local Control Plane keeps under its data directory. */
export const PI_HOST_STORE_FILE = 'control-plane.sqlite'

export type LegacyPiHost = Readonly<{ pid: number; port: number; instanceId: string }>

/** A host that matched the process checks (1-3), before its /health is asked. */
export type LegacyPiHostCandidate = Readonly<{ pid: number; ports: readonly number[] }>

/**
 * Runs a read-only process inspection command synchronously (lsof and ps return in milliseconds,
 * and the common case, nothing holding the store, must not delay a launch). A missing binary throws.
 */
export type LegacyHostCommand = (argv: string[]) => Readonly<{ code: number; stdout: string }>

function defaultCommand(argv: string[]): { code: number; stdout: string } {
  const result = Bun.spawnSync(argv, { stdin: 'ignore', stdout: 'pipe', stderr: 'ignore' })
  return { code: result.exitCode ?? 1, stdout: result.stdout?.toString() ?? '' }
}

/** `lsof -F p` output: one `p<pid>` line per process. */
export function parseLsofPids(stdout: string): number[] {
  const pids = new Set<number>()
  for (const line of stdout.split('\n')) {
    const match = /^p(\d+)$/.exec(line.trim())
    if (match) pids.add(Number(match[1]))
  }
  return [...pids].filter((pid) => Number.isSafeInteger(pid) && pid > 1)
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

/**
 * Checks 1-3 for every process holding this store. Read-only: it never signals anything. Returns
 * an empty list on any other platform or on any inspection failure, so a missing lsof only means
 * no cleanup.
 */
export function findLegacyPiHostCandidates(
  input: Readonly<{
    dataDir: string
    /** The pinned bundle's path; a host's command line must end with its file name. */
    bundlePath: string
    /** Processes this shell already accounts for (the recorded owner, its own child). */
    excludePids?: readonly number[]
    command?: LegacyHostCommand
    platform?: NodeJS.Platform
  }>
): LegacyPiHostCandidate[] {
  const platform = input.platform ?? process.platform
  if (platform !== 'darwin' && platform !== 'linux') return []
  const command = input.command ?? defaultCommand
  const bundleName = basename(input.bundlePath)
  if (!bundleName) return []
  const excluded = new Set(input.excludePids ?? [])
  excluded.add(process.pid)

  let holders: number[]
  try {
    const store = join(input.dataDir, PI_HOST_STORE_FILE)
    const result = command(['lsof', '-n', '-P', '-F', 'p', '--', store])
    // lsof exits 1 when nothing has the file open.
    if (result.code !== 0) return []
    holders = parseLsofPids(result.stdout).filter((pid) => !excluded.has(pid))
  } catch {
    return []
  }

  const found: LegacyPiHostCandidate[] = []
  for (const pid of holders) {
    try {
      const ps = command(['ps', '-ww', '-o', 'ppid=,args=', '-p', String(pid)])
      const line = ps.code === 0 ? parsePsLine(ps.stdout) : undefined
      if (!line || line.ppid !== 1) continue
      if (!line.args.endsWith(`/${bundleName}`)) continue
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
      if (listen.code !== 0) continue
      const ports = parseLoopbackPorts(listen.stdout)
      if (ports.length > 0) found.push({ pid, ports })
    } catch {
      // An unreadable process is not evidence; leave it alone.
    }
  }
  return found
}

/** Check 4: keeps only candidates whose loopback port answers /health as a Pi host. */
export async function confirmLegacyPiHosts(
  candidates: readonly LegacyPiHostCandidate[],
  doFetch: typeof fetch,
  timeoutMs = 2_000
): Promise<LegacyPiHost[]> {
  const confirmed: LegacyPiHost[] = []
  for (const candidate of candidates) {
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
