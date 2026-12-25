// A connection to a workspace's machines that fails says nothing about whether one is online.
import { beforeEach, expect, mock, test } from 'bun:test'
import { ApiClientError } from '@adea-ai/api-client'

const refusal = (status: number) =>
  new ApiClientError('Refused', status, { error: { code: 'refused', message: 'Refused' } } as never)
const client = {
  listWorkspaces: async () => [
    { id: 'wsp_1', name: 'Home' },
    { id: 'wsp_2', name: 'Work' },
  ],
}
const connect = mock(async (_workspace: { id: string }): Promise<string> => 'no_machine')
void mock.module('../src/lib/remote-client', () => ({
  remoteClient: () => client,
  remoteUserId: async () => undefined,
}))
void mock.module('../src/lib/remote-relay', () => ({ connectRemoteWorkspace: connect }))
const { loadRemoteApprovals } = await import('../src/lib/remote-approvals')
const { loadRemoteUsage } = await import('../src/lib/remote-home')
const { loadRemoteDev } = await import('../src/lib/remote-dev')

beforeEach(() => {
  connect.mockImplementation(async () => 'no_machine')
})

test.each([
  ['approvals', loadRemoteApprovals],
  ['plan usage', loadRemoteUsage],
  ['sessions', loadRemoteDev],
] as const)('%s could not be read when no connection could be made', async (_what, load) => {
  // No machine is online: that is an answer.
  await load()
  // The server failed for one of them: whatever waits or runs there is not known.
  connect.mockImplementation(async ({ id }) => {
    if (id === 'wsp_2') throw refusal(503)
    return 'no_machine'
  })
  await expect(load() as Promise<unknown>).rejects.toThrow('Refused')
  // A workspace the account has lost holds nothing back.
  connect.mockImplementation(async ({ id }) => {
    if (id === 'wsp_2') throw refusal(403)
    return 'no_machine'
  })
  await load()
})

test('a failed connection leaves the workspaces that ask to approve this browser', async () => {
  connect.mockImplementation(async ({ id }) => {
    if (id === 'wsp_2') throw refusal(503)
    return 'needs_approval'
  })
  const { workspaces } = await loadRemoteApprovals()
  expect(workspaces.map(({ access }) => access)).toEqual(['needs_approval', 'no_machine'])
  expect((await loadRemoteUsage()).locked).toBe(true)
  expect((await loadRemoteDev()).workspaces).toHaveLength(2)
})
