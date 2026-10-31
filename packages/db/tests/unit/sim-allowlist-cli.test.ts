import { expect, test } from 'bun:test'

import { parseSimAllowlistRequest, runSimAllowlistRequest } from '../../src/sim-allowlist-cli'

const base = { SIM_ALLOWLIST_ACTION: 'grant', SIM_ALLOWLIST_OWNER_EMAIL: ' owner@example.test ' }

test('defaults to every surface and no workspace name', () => {
  expect(parseSimAllowlistRequest(base)).toEqual({
    action: 'grant',
    ownerEmail: 'owner@example.test',
    workspaceName: null,
    surfaces: ['hq', 'room-designer', 'character-designer'],
  })
})

test('narrows to named surfaces and a workspace name', () => {
  expect(
    parseSimAllowlistRequest({
      ...base,
      SIM_ALLOWLIST_ACTION: 'revoke',
      SIM_ALLOWLIST_WORKSPACE_NAME: ' Home ',
      SIM_ALLOWLIST_SURFACES: 'hq, hq ,room-designer',
    })
  ).toEqual({
    action: 'revoke',
    ownerEmail: 'owner@example.test',
    workspaceName: 'Home',
    surfaces: ['hq', 'room-designer'],
  })
})

test('refuses an unknown action, a malformed email and an unknown surface', () => {
  expect(() => parseSimAllowlistRequest({ ...base, SIM_ALLOWLIST_ACTION: 'delete' })).toThrow(
    'grant or revoke'
  )
  expect(() => parseSimAllowlistRequest({ ...base, SIM_ALLOWLIST_OWNER_EMAIL: 'nobody' })).toThrow(
    'email address'
  )
  expect(() => parseSimAllowlistRequest({ ...base, SIM_ALLOWLIST_SURFACES: 'hq,lobby' })).toThrow(
    'Unknown Sim surface: lobby'
  )
})

function operations(owned: ReadonlyArray<{ id: string; name: string }>) {
  const calls: string[] = []
  const lines: string[] = []
  return {
    calls,
    lines,
    ops: {
      ownedWorkspaces: async () => owned,
      change: async (
        action: 'grant' | 'revoke',
        scope: { workspaceId: string; surface: string }
      ) => {
        calls.push(`${action}:${scope.workspaceId}:${scope.surface}`)
        return scope.surface !== 'hq'
      },
      log: (line: string) => lines.push(line),
    },
  }
}

test('applies each surface to the one owned workspace and reports the outcome', async () => {
  const { calls, lines, ops } = operations([{ id: 'w1', name: 'Home' }])
  await runSimAllowlistRequest(parseSimAllowlistRequest(base), ops)
  expect(calls).toEqual(['grant:w1:hq', 'grant:w1:room-designer', 'grant:w1:character-designer'])
  expect(lines).toEqual([
    'grant hq for "Home": unchanged',
    'grant room-designer for "Home": changed',
    'grant character-designer for "Home": changed',
  ])
})

test('a workspace name picks one of several owned workspaces', async () => {
  const { calls, ops } = operations([
    { id: 'w1', name: 'Home' },
    { id: 'w2', name: 'Work' },
  ])
  await runSimAllowlistRequest(
    parseSimAllowlistRequest({
      ...base,
      SIM_ALLOWLIST_ACTION: 'revoke',
      SIM_ALLOWLIST_WORKSPACE_NAME: 'Work',
      SIM_ALLOWLIST_SURFACES: 'hq',
    }),
    ops
  )
  expect(calls).toEqual(['revoke:w2:hq'])
})

test('refuses no match or several matches and changes nothing', async () => {
  const several = operations([
    { id: 'w1', name: 'Home' },
    { id: 'w2', name: 'Work' },
  ])
  await expect(runSimAllowlistRequest(parseSimAllowlistRequest(base), several.ops)).rejects.toThrow(
    'found 2. Owned workspaces: "Home", "Work"'
  )
  const none = operations([])
  await expect(runSimAllowlistRequest(parseSimAllowlistRequest(base), none.ops)).rejects.toThrow(
    'found 0. Owned workspaces: none'
  )
  expect([...several.calls, ...none.calls]).toEqual([])
})
