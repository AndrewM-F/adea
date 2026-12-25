// `adea sessions approve|deny` against a request `adea serve` is waiting on (cli/serve.ts): what
// the command told the operator is what the requester gets.
import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createOperatorApproval, relayApprovalAsk } from '../shell/src/cli/serve'
import { decideRelaySession, readRelayApprovals } from '../shell/src/cli/state'

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})
const scratch = () => {
  const dir = mkdtempSync(join(tmpdir(), 'adea-operator-approval-'))
  dirs.push(dir)
  return dir
}

const code = 'ABCD-EFGH'
const prompt = {
  workspaceId: 'workspace-1',
  requestId: 'request-1',
  kind: 'session',
  memberName: 'You',
  isSelf: true,
  access: 'commands',
  label: 'Chrome on laptop',
  sessionFingerprint: code,
  deviceFingerprint: 'IJKL-MNOP',
  requestedAt: '2026-12-25T00:00:00.000Z',
} as const

describe('an operator answering at the last moment', () => {
  for (const [decision, expected] of [
    ['approve', true],
    ['deny', 'denied'],
  ] as const)
    test(`${decision} during the final wait is the answer, not a timeout`, async () => {
      const dataDir = scratch()
      const lines: string[] = []
      let clock = 0
      const confirm = createOperatorApproval({
        dataDir,
        log: (line) => lines.push(line),
        waitMs: 3_000,
        pollMs: 1_000,
        now: () => clock,
        sleep: async (ms) => {
          clock += ms
          // The command finds the request waiting and answers it just as the wait runs out.
          if (clock === 3_000) expect(decideRelaySession(dataDir, code, decision)).toBe(true)
        },
      })
      expect(await confirm(prompt)).toBe(expected)
      expect(lines.join('\n')).not.toContain('was not answered in time')
      expect(readRelayApprovals(dataDir)).toEqual({ pending: [], decisions: {} })
    })

  test('a request answered on another machine stops waiting here', async () => {
    const dataDir = scratch()
    const lines: string[] = []
    const elsewhere = new AbortController()
    let clock = 0
    const confirm = createOperatorApproval({
      dataDir,
      log: (line) => lines.push(line),
      waitMs: 60_000,
      pollMs: 1_000,
      now: () => clock,
      sleep: async (ms) => {
        clock += ms
        if (clock === 2_000) elsewhere.abort()
      },
    })
    expect(await confirm(prompt, elsewhere.signal)).toBe(false)
    expect(clock).toBe(2_000)
    expect(lines.join('\n')).not.toContain('was not answered in time')
    expect(readRelayApprovals(dataDir)).toEqual({ pending: [], decisions: {} })
  })
})

describe('what the operator is asked (adea#503)', () => {
  const dana = { ...prompt, isSelf: false, memberName: 'Dana', label: 'Browser' } as const
  test('says whose key it is and what it may do', () => {
    expect(relayApprovalAsk(prompt)).toBe('"Chrome on laptop" asks to run work on your machines.')
    expect(relayApprovalAsk({ ...prompt, access: 'own' })).toBe(
      '"Chrome on laptop" asks to run work on your own machines.'
    )
    expect(relayApprovalAsk({ ...dana, access: 'own' })).toBe(
      '"Browser" of Dana asks to run work on their own machines only.'
    )
    expect(relayApprovalAsk({ ...dana, access: 'own', kind: 'device' })).toBe(
      '"Browser" of Dana asks to join this workspace. It runs work only for them.'
    )
    expect(relayApprovalAsk({ ...dana, access: 'content' })).toBe(
      `"Browser" of Dana asks to read this workspace's history.`
    )
  })

  test("a name cannot drive the operator's terminal", () => {
    expect(relayApprovalAsk({ ...dana, access: 'own', memberName: 'Da\u001b[2Kna' })).toContain(
      '"Browser" of Da[2Kna asks'
    )
  })

  test('a listed request names the member', async () => {
    const dataDir = scratch()
    let listed = ''
    const confirm = createOperatorApproval({
      dataDir,
      log: () => {},
      sleep: async () => {
        listed = readRelayApprovals(dataDir).pending[0]!.label
        decideRelaySession(dataDir, code, 'approve')
      },
    })
    expect(await confirm({ ...dana, access: 'own' })).toBe(true)
    expect(listed).toBe('Browser (Dana)')
  })
})
