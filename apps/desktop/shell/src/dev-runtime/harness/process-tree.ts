// Stopping an agent means its commands too. A signal to the harness, or a hangup of its terminal,
// reaches only the harness's own process group: a command an agent runs in a session of its own (as
// Claude Code runs its shell tool) lives on. So the processes under it are read before the stop,
// and whatever is left of them is ended. A process is named by its pid AND its start time, so a pid
// the system gave to something else meanwhile is never signalled.
import { machinePid, signalHostProcess } from '../../flatpak-host'
import { captureOutput } from '../../supervision/capture'

type ProcessRow = Readonly<{
  pid: number
  parentPid: number
  startedAt: number
  command: string
}>
/** Processes to end, by pid, with when each started. */
export type ProcessTree = ReadonlyMap<number, number>

const PS_ROW =
  /^\s*(\d+)\s+(\d+)\s+(\S+)\s+([A-Z][a-z]{2} [A-Z][a-z]{2} +\d{1,2} \d{2}:\d{2}:\d{2} \d{4})\s+(.*)$/
/**
 * Codex's app-server: one daemon that every Codex TUI of the person shares (native-session.ts).
 * The TUI that started it is its parent, but other sessions work in it, so it is never ended with
 * one of them; the turn it runs for the stopped agent is interrupted instead.
 */
const SHARED_DAEMON = /\bapp-server\b/
/** `ps` works a start time out from the clock, so two reads of one process can differ by a second. */
const START_TOLERANCE_MS = 2_000
const POLL_MS = 100
/** How long an asked-to-stop process gets before it is killed, and how long a kill may take. */
const TERM_GRACE_MS = 2_000
const KILL_WAIT_MS = 2_000

const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

/** Every running process here. Throws when they cannot be listed. */
async function runningProcesses(): Promise<readonly ProcessRow[]> {
  if (process.platform !== 'darwin' && process.platform !== 'linux')
    throw new Error('processes cannot be listed on this platform')
  const { stdout } = await captureOutput(
    ['/usr/bin/env', 'LC_ALL=C', '/bin/ps', '-ww', '-A', '-o', 'pid=,ppid=,stat=,lstart=,args='],
    { timeoutMs: 5_000, maxBytes: 16 * 1024 * 1024 }
  )
  const rows: ProcessRow[] = []
  for (const line of stdout.split('\n')) {
    const match = PS_ROW.exec(line)
    if (!match) continue
    const startedAt = Date.parse(match[4]!)
    // A zombie has ended: only its parent has not read its status yet.
    if (match[3]!.startsWith('Z') || !Number.isFinite(startedAt)) continue
    rows.push({
      pid: Number(match[1]),
      parentPid: Number(match[2]),
      startedAt,
      command: match[5]!,
    })
  }
  if (rows.length === 0) throw new Error('no process could be listed')
  return rows
}

const isSame = (row: ProcessRow | undefined, startedAt: number): row is ProcessRow =>
  row !== undefined && Math.abs(row.startedAt - startedAt) <= START_TOLERANCE_MS

/** Adds every process under those already in `tree`, but a shared daemon and what it runs. */
function addDescendants(tree: Map<number, number>, rows: readonly ProcessRow[]): void {
  const byPid = new Map(rows.map((row) => [row.pid, row]))
  for (let grew = true; grew;) {
    grew = false
    for (const row of rows) {
      if (tree.has(row.pid) || row.pid === machinePid() || SHARED_DAEMON.test(row.command)) continue
      const parent = tree.get(row.parentPid)
      if (parent === undefined || !isSame(byPid.get(row.parentPid), parent)) continue
      tree.set(row.pid, row.startedAt)
      grew = true
    }
  }
}

/**
 * The process `pid` and everything under it now; empty when it is not running. Throws when the
 * processes cannot be listed.
 */
export async function processTree(pid: number | null | undefined): Promise<ProcessTree> {
  const tree = new Map<number, number>()
  if (!pid || !Number.isSafeInteger(pid) || pid <= 1 || pid === machinePid()) return tree
  const rows = await runningProcesses()
  const root = rows.find((row) => row.pid === pid)
  if (!root) return tree
  tree.set(root.pid, root.startedAt)
  addDescendants(tree, rows)
  return tree
}

/**
 * Whether `pid` leads the process group in front of its terminal now, as a shell at its prompt does
 * (what Core last saw in front can be older than a program that just started). False when it cannot
 * be read.
 */
export async function ownsTerminal(pid: number): Promise<boolean> {
  if (process.platform !== 'darwin' && process.platform !== 'linux') return false
  const { stdout } = await captureOutput(['/bin/ps', '-o', 'pgid=,tpgid=', '-p', String(pid)], {
    timeoutMs: 5_000,
    maxBytes: 4_096,
  })
  const [group, front] = stdout.trim().split(/\s+/)
  return group === String(pid) && front === group
}

/**
 * Ends what still runs of `tree`, and what those processes started since: asked first, killed after
 * a grace. Answers whether all of it is gone.
 */
export async function endProcessTree(tree: ProcessTree): Promise<boolean> {
  if (tree.size === 0) return true
  const known = new Map(tree)
  const asked = new Set<number>()
  const killAt = Date.now() + TERM_GRACE_MS
  for (;;) {
    let rows: readonly ProcessRow[]
    try {
      rows = await runningProcesses()
    } catch {
      return false
    }
    addDescendants(known, rows)
    const left = rows.filter((row) => {
      const startedAt = known.get(row.pid)
      return startedAt !== undefined && isSame(row, startedAt)
    })
    if (left.length === 0) return true
    const now = Date.now()
    if (now >= killAt + KILL_WAIT_MS) return false
    for (const { pid } of left) {
      if (now < killAt && asked.has(pid)) continue
      asked.add(pid)
      try {
        signalHostProcess(pid, now < killAt ? 'SIGTERM' : 'SIGKILL')
      } catch {
        // Ended since the read.
      }
    }
    await pause(POLL_MS)
  }
}

/**
 * Stops a harness Adea spawned itself, with everything under it. Rejects when any of it still runs,
 * so a stop is never called confirmed too early.
 */
export async function stopHarnessProcess(
  child: Readonly<{ pid?: number; exited: Promise<unknown>; kill(): void }>,
  awaitExit: (exited: Promise<unknown>) => Promise<void>
): Promise<void> {
  const tree = await processTree(child.pid).catch(() => undefined)
  try {
    child.kill()
  } catch {
    // Already gone.
  }
  const ended = tree === undefined || (await endProcessTree(tree))
  await awaitExit(child.exited)
  if (!ended) throw new Error('a process the harness started did not stop')
}
