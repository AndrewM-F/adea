// Process and port helpers the local auth fixture harnesses share. Every child they start
// runs in its own process group so the whole group can be reaped, including after a failure.
import { createServer } from 'node:net'
import type { AddressInfo } from 'node:net'
import type { ChildProcess } from 'node:child_process'
import { setTimeout as delay } from 'node:timers/promises'

/** The errno code Node attaches to a failed system call, when it carries one. */
function errnoCode(error: unknown): string | undefined {
  return typeof error === 'object' && error !== null && 'code' in error
    ? String(error.code)
    : undefined
}

// Ports this process already handed out, so two servers never race for one.
const ports = new Set<number>()

export async function availablePort(): Promise<number> {
  while (true) {
    const server = createServer()
    await new Promise<void>((ok, fail) => {
      server.once('error', fail)
      server.listen(0, '127.0.0.1', ok)
    })
    // A server listening on an IP socket always reports an address, never a socket path.
    const port = (server.address() as AddressInfo).port
    await new Promise<void>((ok, fail) => server.close((error) => (error ? fail(error) : ok())))
    if (!ports.has(port)) {
      ports.add(port)
      return port
    }
  }
}

export function groupAlive(pid: number): boolean {
  try {
    process.kill(-pid, 0)
    return true
  } catch (error) {
    return errnoCode(error) !== 'ESRCH'
  }
}

export function signalGroup(pid: number, signal: NodeJS.Signals): void {
  try {
    process.kill(-pid, signal)
  } catch (error) {
    if (errnoCode(error) !== 'ESRCH') throw error
  }
}

export async function waitUntil(predicate: () => boolean, ms: number): Promise<boolean> {
  const deadline = Date.now() + ms
  while (Date.now() < deadline) {
    if (predicate()) return true
    await delay(100)
  }
  return predicate()
}

export interface ReapOptions {
  readonly graceMs?: number
  readonly killMs?: number
}

export async function reap(
  child: ChildProcess,
  { graceMs = 5_000, killMs = 3_000 }: ReapOptions = {}
): Promise<void> {
  const pid = child.pid
  if (!pid || !groupAlive(pid)) return
  signalGroup(pid, 'SIGTERM')
  if (await waitUntil(() => !groupAlive(pid), graceMs)) return
  signalGroup(pid, 'SIGKILL')
  if (!(await waitUntil(() => !groupAlive(pid), killMs)))
    throw new Error(`process group ${pid} survived SIGKILL`)
}
