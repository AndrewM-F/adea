// Projects made signed out get their names in the account when it signs in, once, and never keep
// the workspace from opening.
import { describe, expect, test } from 'bun:test'
import { ApiClientError } from '@adea-ai/api-client'
import type { ProjectSummary } from '@adea-ai/types'

import { settleCarriedProjects } from '../src/lib/desktop-carry-over'

const WORKSPACE = '00000000-0000-4000-8000-0000000000a1'
const project = (projectId: string, more: object = {}) => ({
  projectId,
  name: `Project ${projectId}`,
  iconKey: 'folder',
  sourceKind: 'repository' as const,
  accent: null,
  archived: false,
  ...more,
})

/** What the service is asked to make. */
const made = (id: string) => ({
  id,
  name: `Project ${id}`,
  iconKey: 'folder',
  sourceKind: 'repository',
})

function rig(projects: readonly object[], refuse: Record<string, Error> = {}) {
  const calls: unknown[][] = []
  const settled: unknown[] = []
  const answer = (id: string, accent: string | null = null) => {
    if (refuse[id]) throw refuse[id]
    return { project: { id, accent } as unknown as ProjectSummary }
  }
  return {
    calls,
    settled,
    run: (waitMs?: number, settleOn: Promise<unknown> = Promise.resolve()) =>
      settleCarriedProjects({
        workspaceId: WORKSPACE,
        ...(waitMs === undefined ? {} : { waitMs }),
        invoke: (async (cmd: string, args: unknown) => {
          if (cmd === 'desktop_identity_carried') return { moves: [], projects }
          expect(cmd).toBe('desktop_identity_carried_settle')
          settled.push(args)
          return null
        }) as never,
        client: () => ({
          createProject: async (workspaceId, input) => {
            await settleOn
            calls.push(['create', workspaceId, input])
            return answer(input.id!)
          },
          updateProject: async (_workspaceId, id, input) => {
            calls.push(['update', id, input])
            return answer(id)
          },
          archiveProject: async (_workspaceId, id) => {
            calls.push(['archive', id])
            return answer(id) as never
          },
        }),
      }),
  }
}

describe('carried projects', () => {
  test('are made in the account under their own ids, with their color and archived state', async () => {
    const { calls, settled, run } = rig([
      project('a', { accent: 'teal' }),
      project('b', { archived: true }),
    ])
    await run()
    expect(calls).toEqual([
      ['create', WORKSPACE, made('a')],
      ['update', 'a', { accent: 'teal' }],
      ['create', WORKSPACE, made('b')],
      ['archive', 'b'],
    ])
    expect(settled).toEqual([{ workspaceId: WORKSPACE, projectIds: ['a', 'b'] }])
  })

  test('that could not be made now are asked for again; a refusal is not', async () => {
    const { settled, run } = rig([project('a'), project('b'), project('c'), project('d')], {
      a: new ApiClientError('offline', 503),
      b: new ApiClientError('taken', 409),
      c: new ApiClientError('slow down', 429),
    })
    await run()
    expect(settled).toEqual([{ workspaceId: WORKSPACE, projectIds: ['b', 'd'] }])
  })

  test('do nothing when there are none, or the shell does not know them', async () => {
    const { settled, run } = rig([])
    await run()
    expect(settled).toEqual([])
    await settleCarriedProjects({
      workspaceId: WORKSPACE,
      invoke: () => Promise.reject(new Error('unknown command')),
      client: () => {
        throw new Error('not needed')
      },
    })
  })

  test('open the workspace after a while when the service does not answer', async () => {
    const service = Promise.withResolvers<void>()
    const { settled, run } = rig([project('a')], {})
    await run(5, service.promise)
    expect(settled).toEqual([])
    service.resolve()
    await Bun.sleep(1)
    expect(settled).toHaveLength(1)
  })
})
