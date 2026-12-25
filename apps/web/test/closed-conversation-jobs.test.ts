// A job a lead started is a Task whose state moves when its turn's jobs are read. With the
// conversation closed nothing else reads them, so Home does.
import { expect, mock, test } from 'bun:test'
import type { ChannelSummary } from '@adea-ai/types'

const children = mock(async (_workspace: string, _intent: string): Promise<unknown> => ({}))
const turn = {
  channelId: 'c1',
  intentId: 'int_1',
  dispatchId: 'dsp_1',
  messageId: 'msg_1',
  state: 'running',
}
const channel = { id: 'c1', title: 'Launch', lifecycleState: 'active' } as unknown as ChannelSummary
const client = {
  listWorkspaces: async () => [{ id: 'wsp_1', name: 'Home' }],
  listChannels: async () => [channel],
  getActiveLeadTurns: async () => ({ leadTurns: [turn] }),
  getChannelLeadTurns: async () => ({ leadTurns: [turn, { ...turn, state: 'completed' }] }),
  getLeadTurnStatus: async () => ({ leadTurn: turn }),
  getLeadTurnChildren: children,
  leadTurnEvents: () => undefined,
}
void mock.module('../src/lib/remote-client', () => ({
  remoteClient: () => client,
  remoteUserId: async () => undefined,
}))
void mock.module('../src/lib/remote-relay', () => ({
  connectRemoteWorkspace: async () => 'connected',
}))
const { readHomeLeadApprovals } = await import('../src/lib/home-lead-read')
const { loadRemoteApprovals } = await import('../src/lib/remote-approvals')

test.each([
  ['the desktop Home', () => readHomeLeadApprovals(client as never, 'wsp_1', [channel])],
  ['Octy', loadRemoteApprovals],
] as const)('%s reads the jobs of a live turn, once', async (_where, read) => {
  children.mockClear()
  await read()
  expect(children.mock.calls.map(([workspace, intent]) => [workspace, intent])).toEqual([
    ['wsp_1', 'int_1'],
  ])
  // Jobs that cannot be read take nothing else away.
  children.mockImplementationOnce(async () => Promise.reject(new Error('Offline')))
  await read()
})
