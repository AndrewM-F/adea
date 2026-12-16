import { createHash } from 'node:crypto'
import type { PortRecord } from '../../../../../../packages/types/src/dev-runtime'
import { parseLsofOutput } from '../browser/port-inventory'
import { completed, type CappedCommandRunner } from './capped-command'
import { readLinuxProcListeningServices } from './linux-proc-ports'
import { normalizeStartIdentity, parseProcessListing } from './machine-inventory'
import type { TerminalProcessObservation } from './terminal-processes'

const MAX_ANCESTORS = 16
const PROCESS_LIST = ['ps', '-axww', '-o', 'pid=,ppid=,uid=,rss=,time=,lstart=,comm=']
const LISTENERS = ['lsof', '-nP', '-i4TCP', '-sTCP:LISTEN', '-F', 'pcn']

export async function observeSessionPorts(
  run: CappedCommandRunner,
  observeTerminals: () => Promise<readonly TerminalProcessObservation[]>
): Promise<readonly PortRecord[]> {
  const before = await run(PROCESS_LIST)
  if (!completed(before)) return []
  const listening = await run(LISTENERS)
  const candidates = completed(listening)
    ? parseLsofOutput(listening.stdout, { distinguishProcesses: true })
    : process.platform === 'linux' && listening.spawnFailed
      ? (readLinuxProcListeningServices({ ipv4Only: true, distinguishProcesses: true }) ?? [])
      : []
  if (candidates.length === 0) return []
  const terminals = await observeTerminals()
  if (terminals.length === 0) return []
  const after = await run(PROCESS_LIST)
  if (!completed(after)) return []
  const beforeByPid = new Map(parseProcessListing(before.stdout).map((row) => [row.pid, row]))
  const afterByPid = new Map(parseProcessListing(after.stdout).map((row) => [row.pid, row]))
  const terminalByPid = new Map(terminals.map(({ record }) => [record.pid, record]))
  const counts = new Map<number, number>()
  for (const { port } of candidates) counts.set(port, (counts.get(port) ?? 0) + 1)
  const observedAt = new Date().toISOString()

  function ownerOf(pid: number) {
    const uid = beforeByPid.get(pid)?.uid
    for (let depth = 0; depth < MAX_ANCESTORS && pid > 0; depth += 1) {
      const prior = beforeByPid.get(pid)
      const current = afterByPid.get(pid)
      if (
        !prior ||
        !current ||
        prior.uid !== uid ||
        prior.uid !== current.uid ||
        prior.ppid !== current.ppid ||
        prior.startIdentity !== current.startIdentity ||
        prior.executableIdentity !== current.executableIdentity
      )
        return undefined
      const terminal = terminalByPid.get(pid)
      if (terminal) {
        const executable = createHash('sha256').update(current.executableIdentity).digest('hex')
        return current.startIdentity === normalizeStartIdentity(terminal.startIdentity) &&
          terminal.executableIdentity === `sha256:${executable}`
          ? terminal
          : undefined
      }
      pid = current.ppid
    }
    return undefined
  }

  return candidates.flatMap(({ port, pid }) => {
    if (pid === null || counts.get(port) !== 1) return []
    const owner = ownerOf(pid)
    const listener = afterByPid.get(pid)
    if (!owner || !listener) return []
    return [
      {
        id: createHash('sha256')
          .update(JSON.stringify([owner.id, owner.generation, port, pid, listener.startIdentity]))
          .digest('hex'),
        scope: owner.scope,
        protocol: 'tcp',
        host: '127.0.0.1',
        port,
        owner: 'adea',
        processRecordId: owner.id,
        ...(owner.runtimeSessionId ? { runtimeSessionId: owner.runtimeSessionId } : {}),
        generation: owner.generation,
        state: 'observed',
        observedAt,
      },
    ]
  })
}
