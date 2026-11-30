import { expect, test } from 'bun:test'
import type { AgentHqApiClient } from '@adea-ai/api-client'
import { QueryClient } from '@tanstack/solid-query'
import { createRoot, createSignal, flush } from 'solid-js'

import { useQuery, workspaceMutationOptions } from '../../src'

const archivedId = 'workspace-archived'
const otherId = 'workspace-other'
const tick = () => new Promise((resolve) => setTimeout(resolve, 0))

function api(): AgentHqApiClient {
  return {
    archiveWorkspace: async (workspaceId: string) => ({ archived: true as const, workspaceId }),
    reopenWorkspace: async (workspaceId: string) => ({
      workspace: { id: workspaceId, name: 'Reopened' },
    }),
  } as unknown as AgentHqApiClient
}

test('after an archive, no view asks the server for the archived workspace until it is reopened', async () => {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const asked: string[] = []
  const read = (workspaceId: () => string) =>
    useQuery(
      () => ({
        queryKey: ['workspaces', workspaceId(), 'agents', 'list'],
        queryFn: async () => {
          asked.push(workspaceId())
          return [`agents of ${workspaceId()}`]
        },
      }),
      () => queryClient
    )

  // A view already showing the workspace when it is archived.
  const [shown, setShown] = createSignal(archivedId)
  const mounted = createRoot((dispose) => ({ dispose, query: read(shown) }))
  flush()
  await tick()
  expect(asked).toEqual([archivedId])

  const archive = workspaceMutationOptions.archive(api(), queryClient)
  const input = { confirmed: true as const, workspaceId: archivedId }
  await archive.onSuccess(await archive.mutationFn(input), input)
  asked.length = 0

  // The shell has not moved yet: a view mounts with the archived ID, and the mounted one re-reads
  // its options after the archive removed its cache.
  const late = createRoot((dispose) => ({ dispose, query: read(() => archivedId) }))
  setShown(archivedId)
  flush()
  await tick()
  await queryClient.refetchQueries()
  await tick()
  expect(asked).toEqual([])
  expect(late.query.fetchStatus).toBe('idle')

  // Another workspace still reads, and moving the mounted view there fetches it.
  setShown(otherId)
  flush()
  await tick()
  expect(asked).toEqual([otherId])
  late.dispose()

  // Reopened, the workspace reads again.
  const reopen = workspaceMutationOptions.reopen(api(), queryClient)
  await reopen.onSuccess(await reopen.mutationFn(archivedId), archivedId)
  asked.length = 0
  const reopened = createRoot((dispose) => ({ dispose, query: read(() => archivedId) }))
  flush()
  await tick()
  expect(asked).toEqual([archivedId])
  reopened.dispose()
  mounted.dispose()
})
