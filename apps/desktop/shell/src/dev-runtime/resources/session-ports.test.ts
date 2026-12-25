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

test('finds a server whose workers share its socket', async () => {
  // What `uvicorn --reload` or a worker pool opens: lsof lists the parent and every worker.
  const listing = [shell, child, ps(210, 200, '/usr/bin/node'), ps(220, 210, '/usr/bin/node')]
  const observed = await scan(
    listing.join('\n'),
    'p200\nn127.0.0.1:8000\np210\nn127.0.0.1:8000\np220\nn127.0.0.1:8000\n'
  )
  expect(observed.map((record) => record.port)).toEqual([8000])
})

test('finds a server that listens on every address through one IPv6 socket', async () => {
  // What `next dev` or Node's `listen(3000)` opens. lsof lists it only when IPv6 is asked for.
  const listing = [shell, child].join('\n')
  const observed = await observeSessionPorts(
    async (argv) => ({
      exitCode: 0,
      stdout:
        argv[0] === 'ps'
          ? listing
          : argv.includes('-i4TCP')
            ? ''
            : 'p200\ncnode\nn*:3000\nn[::1]:4000\n',
      timedOut: false,
      truncated: false,
      spawnFailed: false,
    }),
    async () => [terminal]
  )
  // A server on `::1` alone is not reachable at 127.0.0.1, which a preview connects to.
  expect(observed.map((record) => record.port)).toEqual([3000])
})

test('the browser pane also finds a server on `::1` alone, unless another program shares its port', async () => {
  const listing = [shell, child, ps(300, 60, 'another-server')].join('\n')
  const find = async (listeners: string) =>
    (
      await observeSessionPorts(
        async (argv) => ({
          exitCode: 0,
          stdout: argv[0] === 'ps' ? listing : listeners,
          timedOut: false,
          truncated: false,
          spawnFailed: false,
        }),
        async () => [terminal],
        { ipv6Loopback: true }
      )
    ).map((record) => `${record.host} ${record.port}`)
  expect(await find('p200\nn[::1]:5173\n')).toEqual(['::1 5173'])
  // One server on both addresses.
  expect(await find('p200\nn[::1]:5173\nn127.0.0.1:5173\n')).toEqual(['127.0.0.1 5173'])
  // `localhost` could reach either one.
  expect(await find('p200\nn127.0.0.1:5173\np300\nn[::1]:5173\n')).toEqual([])
})
