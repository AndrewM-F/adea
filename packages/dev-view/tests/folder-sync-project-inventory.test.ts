import { expect, test } from 'bun:test'
import { createFolderSyncClient } from '../src/machines/folder-sync'
import type { DevRuntimeService } from '../src/platform'

test('local and paired folder choices include the 501st project', async () => {
  const projects = Array.from({ length: 501 }, (_, i) => ({
    id: String(i),
    lifecycle: 'ready',
    repos: [{ canonicalRoot: '/fixture/' + i }],
  }))
  const client = createFolderSyncClient({
    state: () => ({ status: 'ready' }),
    preferenceScope: () => ({ accountId: 'a', workspaceId: 'w', runtimeNodeId: 'n' }),
    execute: async (cmd: { body: { limit?: number } }) => ({
      ok: true,
      value: { items: projects.slice(0, cmd.body.limit) },
    }),
  } as unknown as DevRuntimeService)
  for (const items of [await client.projects(), await client.remoteProjects('desk')]) {
    expect(items).toHaveLength(501)
    expect(items).toContainEqual({ id: '500', label: '500' })
  }
})
