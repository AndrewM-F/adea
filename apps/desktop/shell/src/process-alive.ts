import { spawnSync } from 'node:child_process'
import { inFlatpak, signalHostProcess } from './flatpak-host'
import { readFileSync } from 'node:fs'

/**
 * Whether a process id belongs to a live process. On Linux `kill(id, 0)` also succeeds for a thread
 * id, and a container that starts again after a kill gives out the same low numbers: a recorded id
 * then names a thread of something else, often of this very process.
 */
export function processAlive(pid: number, procRoot = '/proc'): boolean {
  try {
    signalHostProcess(pid, 0)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EPERM') return false
  }
  // A Flatpak's /proc has the sandbox's processes only.
  return process.platform !== 'linux' || inFlatpak() || !isThread(pid, procRoot)
}

/** `/proc/<id>/status` names the process a thread belongs to; unreadable says nothing. */
function isThread(id: number, procRoot: string): boolean {
  try {
    const group = /^Tgid:\s*(\d+)$/m.exec(readFileSync(`${procRoot}/${id}/status`, 'utf8'))?.[1]
    return group !== undefined && Number(group) !== id
  } catch {
    return false
  }
}

/** The same from the computer's `ps`, to the second. */
function psStartedAt(pid: number): number | undefined {
  const { stdout } = spawnSync('ps', ['-o', 'lstart=', '-p', String(pid)], {
    encoding: 'utf8',
    env: { PATH: process.env.PATH, LC_ALL: 'C' },
  })
  const at = Date.parse(stdout ?? '')
  return Number.isFinite(at) ? at : undefined
}

/** Linux counts process times in hundredths of a second (USER_HZ), whatever the kernel uses. */
const TICK_MS = 10

/** When a process started, in ms since the epoch. Linux only; undefined when it cannot be read. */
export function linuxProcessStartedAt(pid: number, procRoot = '/proc'): number | undefined {
  if (inFlatpak()) return psStartedAt(pid)
  try {
    const stat = readFileSync(`${procRoot}/${pid}/stat`, 'utf8')
    // The name is in parentheses and may hold spaces; the start time is the 20th field after it.
    const ticks = Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19])
    const boot = Number(/^btime (\d+)$/m.exec(readFileSync(`${procRoot}/stat`, 'utf8'))?.[1])
    return Number.isFinite(ticks) && Number.isFinite(boot)
      ? boot * 1_000 + ticks * TICK_MS
      : undefined
  } catch {
    return undefined
  }
}
