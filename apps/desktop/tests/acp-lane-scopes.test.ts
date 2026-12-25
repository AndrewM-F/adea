// Every workspace on this computer keeps its structured agent connections in one file. A write for
// one workspace must leave the others' records, or a restart no longer finds the connection an
// earlier app process left live and its run reads as working forever.
import { afterEach, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import type { AuthorityAudit } from '../shell/src/dev-runtime/audit'
import type { DevScope } from '../shell/src/dev-runtime/authority'
import {
  ACP_HARNESS_NOT_RUNNING_AT_START,
  createAcpLane,
  type AcpLaneDriver,
} from '../shell/src/dev-runtime/harness/acp-lane'

const scopeOf = (workspace: string): DevScope => ({
  accountId: '00000000-0000-4000-8000-000000000001',
  workspaceId: `00000000-0000-4000-8000-0000000000${workspace}`,
  runtimeNodeId: '00000000-0000-4000-8000-000000000003',
})
const FIRST = scopeOf('a1')
const SECOND = scopeOf('b2')

const driver: AcpLaneDriver = {
  driverId: 'acp-stdio',
  driverVersion: '1',
  async spawn() {
    return {
      ok: true,
      handshake: {
        protocolVersion: '1',
        capabilities: ['session'],
        sessionOperations: ['session.new', 'session.prompt'],
        history: 'unavailable',
        processIdentity: 'pid:1',
      },
    }
  },
  async close() {},
}

const folders: string[] = []
afterEach(() => {
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true })
})

/** One app process's lanes on one data folder; a new call is a relaunch. */
function appOn(dataDir: string) {
  const lane = (scope: DevScope) => createAcpLane({ dataDir, scope, driver })
  return { first: lane(FIRST), second: lane(SECOND) }
}

const connect = (lane: ReturnType<typeof createAcpLane>, runtimeSessionId: string) =>
  lane.connect({
    runtimeSessionId,
    installation: { id: 'install-1', acpAvailability: 'available' } as Parameters<
      typeof lane.connect
    >[0]['installation'],
  })

test("connecting in one workspace keeps another workspace's live connection for the next start", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'adea-acp-scopes-'))
  folders.push(dataDir)
  const before = appOn(dataDir)
  const left = await connect(before.first, 'session-first')
  const other = await connect(before.second, 'session-second')
  expect(before.first.readyFor('session-first')?.id).toBe(left.id)

  // The app quits without closing either; the next one settles each workspace's own.
  const after = appOn(dataDir)
  expect(after.second.retireStale().map((entry) => entry.id)).toEqual([other.id])
  expect(after.first.retireStale()).toMatchObject([
    { id: left.id, state: 'closed', closeReason: ACP_HARNESS_NOT_RUNNING_AT_START },
  ])
  expect(after.first.list().map((entry) => entry.id)).toEqual([left.id])
  expect(after.second.list().map((entry) => entry.id)).toEqual([other.id])
})

test('answering a question is audited by its request, never by what was asked or said', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'adea-acp-audit-'))
  folders.push(dataDir)
  const audited: Parameters<AuthorityAudit['append']>[0][] = []
  let settled = true
  const lane = createAcpLane({
    dataDir,
    scope: FIRST,
    driver: { ...driver, answerQuestion: () => ({ ok: settled }) },
    audit: { append: (entry: (typeof audited)[number]) => audited.push(entry) } as never,
  })
  const connection = await connect(lane, 'session-first')
  audited.length = 0
  const answer = {
    acpConnectionId: connection.id,
    expectedGeneration: connection.generation,
    runtimeSessionId: 'session-first',
    requestId: 'question:1',
  }
  expect(
    lane.answerQuestion({ ...answer, answers: [{ questionId: 'q0', text: 'The secret one' }] })
  ).toEqual({ ok: true })
  expect(lane.answerQuestion(answer)).toEqual({ ok: true })
  // Nothing was settled, so there is nothing to record.
  settled = false
  expect(lane.answerQuestion(answer)).toMatchObject({ code: 'already_completed' })
  expect(audited).toEqual([
    {
      action: 'harness.acp.question_answered',
      subjectId: connection.id,
      outcome: 'granted',
      detail: { requestId: 'question:1', outcome: 'answered' },
    },
    {
      action: 'harness.acp.question_answered',
      subjectId: connection.id,
      outcome: 'denied',
      detail: { requestId: 'question:1', outcome: 'unanswered' },
    },
  ])
})
