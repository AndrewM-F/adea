import { expect, test } from 'bun:test'
import { remoteChildAvailable } from '../src/lib/remote-child-availability'
import type { AgentHqApiClient } from '@adea-ai/api-client'
const scope = {
  workspaceId: 'workspace',
  intentId: 'intent',
  dispatchId: 'dispatch',
  delegationId: 'dlg_01ARZ3NDEKTSV4RRFFQ69G5FAV',
}
const owner = {
  delegationId: scope.delegationId,
  childExecutionId: 'exe_01ARZ3NDEKTSV4RRFFQ69G5FAV',
  childAttemptId: 'att_01ARZ3NDEKTSV4RRFFQ69G5FAV',
  runtimeConnectionId: 'rtc_01ARZ3NDEKTSV4RRFFQ69G5FAV',
  nativeSessionId: 'ses_01ARZ3NDEKTSV4RRFFQ69G5FAV',
  ownerInstanceId: '00000000-0000-4000-8000-000000000005',
  permission: 'none',
}
const target = {
  availability: 'available',
  delegationId: scope.delegationId,
  childExecutionId: owner.childExecutionId,
  childAttemptId: owner.childAttemptId,
  target: {
    runtimeConnectionId: owner.runtimeConnectionId,
    nativeSessionId: owner.nativeSessionId,
  },
}
const leadTurn = {
  availability: 'available',
  intentId: scope.intentId,
  dispatchId: scope.dispatchId,
}
const read = (value: unknown) =>
  ({ getLeadTurnChildTarget: async () => value }) as Pick<
    AgentHqApiClient,
    'getLeadTurnChildTarget'
  >

test('3.2 and missing owner capability never enable opening, verified 3.3 does', async () => {
  expect(await remoteChildAvailable(read({ leadTurn, childTarget: target }), scope)).toBe(false)
  expect(
    await remoteChildAvailable(
      read({ leadTurn, childTarget: target, childRemoteOwner: owner }),
      scope
    )
  ).toBe(true)
})
test('foreign, malformed, unavailable and failed reads fail closed', async () => {
  for (const response of [
    { leadTurn: { ...leadTurn, intentId: 'other' }, childTarget: target, childRemoteOwner: owner },
    {
      leadTurn: { ...leadTurn, dispatchId: 'other' },
      childTarget: target,
      childRemoteOwner: owner,
    },
    {
      leadTurn,
      childTarget: target,
      childRemoteOwner: { ...owner, childAttemptId: 'att_01ARZ3NDEKTSV4RRFFQ69G5FAW' },
    },
    { leadTurn, childTarget: target, childRemoteOwner: { ...owner, permission: 'control' } },
    { leadTurn, childTarget: target, childRemoteOwner: { ...owner, ownerInstanceId: 'invalid' } },
    { leadTurn, childTarget: { availability: 'unavailable' }, childRemoteOwner: owner },
  ])
    expect(await remoteChildAvailable(read(response), scope)).toBe(false)
  expect(
    await remoteChildAvailable(
      {
        getLeadTurnChildTarget: async () => {
          throw new Error('revoked')
        },
      },
      scope
    )
  ).toBe(false)
})
