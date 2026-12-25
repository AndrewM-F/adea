// The ACP lane keeps a bounded record of the connections it made: a chat opened or woken makes one,
// so a machine in daily use goes past any fixed number.
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, expect, test } from 'bun:test'

import { createAcpLane, type AcpLaneDriver } from '../shell/src/dev-runtime/harness/acp-lane'

const directories: string[] = []
afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true })
})

const driver: AcpLaneDriver = {
  driverId: 'stand-in',
  driverVersion: '1',
  spawn: async ({ connectionId }) => ({
    ok: true,
    handshake: {
      protocolVersion: '1',
      capabilities: ['session'],
      sessionOperations: ['session.new'],
      history: 'unavailable',
      processIdentity: connectionId,
    },
  }),
  close: async () => {},
}

test('keeps every live connection and the newest ended ones, up to what a listing shows', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'adea-acp-lane-'))
  directories.push(dataDir)
  const lane = createAcpLane({
    scope: { accountId: 'account', workspaceId: 'workspace', runtimeNodeId: 'node' },
    dataDir,
    driver,
  })
  const connect = (runtimeSessionId: string) =>
    lane.connect({
      runtimeSessionId,
      installation: { id: 'install', acpAvailability: 'available' } as Parameters<
        typeof lane.connect
      >[0]['installation'],
    })

  const live = await connect('kept-open')
  const file = join(dataDir, 'dev-runtime', 'harness', 'acp-connections.json')
  const stored = JSON.parse(readFileSync(file, 'utf8')) as { records: object[] }
  const at = Date.parse(live.observedAt)
  for (let index = 0; index < 2000; index += 1)
    stored.records.push({
      ...stored.records[0],
      id: `ended-${index}`,
      runtimeSessionId: `ended-${index}`,
      state: 'closed',
      observedAt: new Date(at + index).toISOString(),
    })
  writeFileSync(file, JSON.stringify(stored))

  const newest = await connect('just-opened')
  const listed = lane.list().map((connection) => connection.id)
  expect(listed).toHaveLength(500)
  expect(listed).toContain(live.id)
  expect(listed).toContain(newest.id)
  expect(listed).toContain('ended-1999')
  expect(listed).not.toContain('ended-1500')
  expect(lane.readyFor('kept-open')?.id).toBe(live.id)
  expect((JSON.parse(readFileSync(file, 'utf8')) as { records: object[] }).records).toHaveLength(
    500
  )
})
