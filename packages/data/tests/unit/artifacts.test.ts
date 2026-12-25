import { describe, expect, test } from 'bun:test'
import type { ArtifactSummary } from '@adea-ai/types'
import { QueryClient } from '@tanstack/solid-query'

import { artifactQueryKeys, artifactQueryOptions } from '../../src'

const row = (id: string, filename = id) => ({ id, filename }) as ArtifactSummary

describe('Artifact query contracts', () => {
  test('keeps metadata caches workspace scoped', () => {
    expect(artifactQueryKeys.list('workspace-a')).not.toEqual(artifactQueryKeys.list('workspace-b'))
    expect(artifactQueryKeys.detail('workspace-a', 'artifact-1')).toEqual([
      'workspaces',
      'workspace-a',
      'artifacts',
      'detail',
      'artifact-1',
    ])
  })

  test('a refetched list reads the attachments older than its page again, in the same answer', async () => {
    // What the server lets the viewer read by id now: one renamed, one no longer readable.
    const readable = [row('old', 'renamed.md')]
    const reads: (readonly string[])[] = []
    const api = {
      listArtifactsPage: async () => ({ artifacts: [row('new')], next: 'cursor' }),
      listArtifactsByIds: async (_workspaceId: string, ids: readonly string[]) => {
        reads.push(ids)
        return readable
      },
    } as never
    const queryClient = new QueryClient()
    const options = { ...artifactQueryOptions.list(api, 'w'), staleTime: 0 }
    const first = await queryClient.fetchQuery(options)
    expect(reads).toEqual([])
    // The transcript's backfill resolved two attachments the page does not hold.
    queryClient.setQueryData(options.queryKey, { ...first, named: [row('old'), row('revoked')] })

    const refetched = await queryClient.fetchQuery(options)
    expect(reads).toEqual([['old', 'revoked']])
    expect(refetched.named).toEqual([row('old', 'renamed.md')])
    expect(refetched.first).toEqual({ artifacts: [row('new')], next: 'cursor' })

    // A failed read of them never fails the list.
    const denied = artifactQueryOptions.list(
      {
        listArtifactsPage: async () => ({ artifacts: [row('new')] }),
        listArtifactsByIds: async () => Promise.reject(new Error('offline')),
      } as never,
      'w'
    )
    expect((await queryClient.fetchQuery({ ...denied, staleTime: 0 })).named).toBeUndefined()
  })
})
