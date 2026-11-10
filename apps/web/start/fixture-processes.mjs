// Process and port helpers the local auth fixture harnesses share. Every child they start
// runs in its own process group so the whole group can be reaped, including after a failure.
import { createServer } from 'node:net'
import { setTimeout as delay } from 'node:timers/promises'

// Ports this process already handed out, so two servers never race for one.
const ports = new Set()

export async function availablePort() {
  while (true) {
    const server = createServer()
    await new Promise((ok, fail) => {
      server.once('error', fail)
      server.listen(0, '127.0.0.1', ok)
    })
    const port = server.address().port
    await new Promise((ok, fail) => server.close((error) => (error ? fail(error) : ok())))
    if (!ports.has(port)) {
      ports.add(port)
      return port
    }
  }
}

export function groupAlive(pid) {
  try {
    process.kill(-pid, 0)
    return true
  } catch (error) {
    return error.code !== 'ESRCH'
  }
}

export function signalGroup(pid, signal) {
  try {
    process.kill(-pid, signal)
  } catch (error) {
    if (error.code !== 'ESRCH') throw error
  }
}

export async function waitUntil(predicate, ms) {
  const deadline = Date.now() + ms
  while (Date.now() < deadline) {
    if (predicate()) return true
    await delay(100)
  }
  return predicate()
}

export async function reap(child, { graceMs = 5_000, killMs = 3_000 } = {}) {
  if (!child.pid || !groupAlive(child.pid)) return
  signalGroup(child.pid, 'SIGTERM')
  if (await waitUntil(() => !groupAlive(child.pid), graceMs)) return
  signalGroup(child.pid, 'SIGKILL')
  if (!(await waitUntil(() => !groupAlive(child.pid), killMs)))
    throw new Error(`process group ${child.pid} survived SIGKILL`)
}
