// An agent's standing rules (#448) over the desktop shell: each call names the operation and its
// fields only, and each reply is decoded strictly to what the Rules section shows.
import { afterEach, expect, test } from 'bun:test'

import { desktopStandingRulesService } from '../src/lib/desktop-standing-rules'

const agent = { workspaceId: 'w', profileId: 'prf_01K8Z0CTYEAD0000000000000A' }
const stored = {
  ruleId: 'rul_01K9Z4M2Q8W6T3N5R7V1X0B2CD',
  workspaceId: 'wsp_01JABCDEF0123456789ABCDEFG',
  profileId: agent.profileId,
  tool: 'gitlab',
  action: 'merge-request.create-draft',
  scope: 'project:adea',
  label: 'Open draft merge requests in adea',
  source: 'approval',
  sourceInteractionId: 'int_01K9Z4M2Q8W6T3N5R7V1X0B2CD',
  grantedBy: 'svc_agent-hq',
  createdAt: '2026-12-19T09:00:00.000Z',
  revision: 1,
  updatedAt: '2026-12-19T09:00:00.000Z',
}

afterEach(() => {
  delete (globalThis as { window?: unknown }).window
})

function shell(answer: (operation: string) => unknown) {
  const calls: Array<{ cmd: string; args?: Record<string, unknown> }> = []
  ;(globalThis as { window?: unknown }).window = {
    __adeaDesktop: {
      invoke: async (cmd: string, args?: Record<string, unknown>) => {
        calls.push({ cmd, ...(args ? { args } : {}) })
        return answer(String(args?.operation))
      },
      listen: async () => () => undefined,
    },
  }
  return calls
}

test('a listed rule keeps only what the Rules section shows', async () => {
  const calls = shell(() => ({ rules: [stored] }))
  expect(await desktopStandingRulesService.list(agent)).toEqual([
    {
      ruleId: stored.ruleId,
      tool: 'gitlab',
      action: 'merge-request.create-draft',
      scope: 'project:adea',
      label: 'Open draft merge requests in adea',
      source: 'approval',
      createdAt: stored.createdAt,
      revision: 1,
    },
  ])
  expect(calls).toEqual([
    {
      cmd: 'standing_rules',
      args: { workspaceId: 'w', operation: 'list', input: { profileId: agent.profileId } },
    },
  ])
})

test('Always allow names the approval it came from; a bad reply is refused', async () => {
  const calls = shell(() => ({ rule: stored }))
  const draft = {
    tool: 'gitlab',
    action: 'merge-request.create-draft',
    scope: 'project:adea',
    label: 'Open draft merge requests in adea',
  }
  await desktopStandingRulesService.grant(agent, draft, stored.sourceInteractionId)
  expect(calls[0]!.args).toEqual({
    workspaceId: 'w',
    operation: 'grant',
    input: {
      profileId: agent.profileId,
      ...draft,
      sourceInteractionId: stored.sourceInteractionId,
    },
  })
  shell(() => ({ rule: { ...stored, revision: '1' } }))
  await expect(desktopStandingRulesService.revoke(agent, stored.ruleId)).rejects.toThrow(
    'corrupt_state'
  )
})

test('a shell or host without rules reads as unavailable', async () => {
  shell(() => {
    throw new Error('unknown command: standing_rules')
  })
  expect(await desktopStandingRulesService.available('w')).toBe(false)
  shell(() => ({ available: true }))
  expect(await desktopStandingRulesService.available('w')).toBe(true)
})
