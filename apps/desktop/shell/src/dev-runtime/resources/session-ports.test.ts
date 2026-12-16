import { expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { observeSessionPorts } from './session-ports'
import type { TerminalProcessObservation } from './terminal-processes'

const stamp = 'Wed Dec 16 00:00:00 2026'
const ps = (pid: number, parent: number, executable: string, started = stamp) =>
  `${pid} ${parent} 501 128 0:00.00 ${started} ${executable}`
const shell = ps(100, 50, '/bin/bash')
const child = ps(200, 100, '/usr/bin/node')
const scope = { accountId: 'a', workspaceId: 'w', runtimeNodeId: 'r' }
const terminal: TerminalProcessObservation = {
  record: {
    id: 'process-100',
    scope,
    runtimeSessionId: 'session-a',
    worktreeId: 'checkout',
    ownerKind: 'terminal',
    ownerId: 'terminal-a',
    pid: 100,
    startIdentity: stamp,
    executableIdentity: 'sha256:' + createHash('sha256').update('/bin/bash').digest('hex'),
    generation: 3,
    state: 'running',
  },
  sample: { pid: 100, residentBytes: 0, cpuSeconds: 0 },
}

function scan(before: string, listeners: string, after = before) {
  const result = [before, listeners, after]
  return observeSessionPorts(
    async () => ({
      exitCode: 0,
      stdout: result.shift() ?? '',
      timedOut: false,
      truncated: false,
      spawnFailed: false,
    }),
    async () => [terminal]
  )
}

test('reports a listener descended from the selected terminal without a forwarding URL', async () => {
  const observed = await scan(
    [shell, child, ps(300, 60, 'another-server')].join('\n'),
    'p200\nn127.0.0.1:5173\np300\nn*:5174\n'
  )
  expect(observed).toHaveLength(1)
  expect(observed[0]).toMatchObject({
    host: '127.0.0.1',
    port: 5173,
    processRecordId: 'process-100',
    runtimeSessionId: 'session-a',
    generation: 3,
  })
  expect(observed[0]?.preview).toBeUndefined()
})

test('rejects ambiguous listeners and changed process identities', async () => {
  const listing = [shell, child, ps(300, 60, 'another-server')].join('\n')
  expect(await scan(listing, 'p200\nn*:5173\np300\nn127.0.0.1:5173\n')).toEqual([])
  expect(
    await scan(
      listing,
      'p200\nn*:5173\n',
      [shell, ps(200, 100, '/usr/bin/node', 'Wed Dec 16 00:01:00 2026')].join('\n')
    )
  ).toEqual([])
})
