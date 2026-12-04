import { describe, expect, mock, test } from 'bun:test'
import { Effect, Exit, Layer } from 'effect'

// Workspace route admission reads a desktop session and the caller's membership of the workspace in
// one statement (adea#324): the permission check is handed the membership that statement read, so it
// does not read it again. A cookie session or a path id that is not a UUID reads it separately.
const WORKSPACE_ID = '00000000-0000-4000-8000-0000000000aa'
const MEMBERSHIP = Object.freeze({ role: 'owner', userId: 'user-1', workspaceId: WORKSPACE_ID })
const reads: string[] = []

mock.module('server-only', () => ({}))
mock.module('@adea-ai/db', () => ({
  resolveDesktopSessionWithMembershipAndScope: async (
    _database: unknown,
    _lookup: unknown,
    workspaceId: string
  ) => {
    reads.push(`session+membership:${workspaceId}`)
    return {
      data: { membership: MEMBERSHIP, scope: null },
      session: { userId: 'user-1' },
    }
  },
}))
const { admitWorkspaceRoute } = await import('../src/server/effect/workspace-route')
const { requestAuthorityLayer } = await import('../src/server/effect/request-authority')
const { requestDatabaseLayer } = await import('../src/server/effect/database')

type Seen = { membership?: unknown; readSession: boolean }

function admit(workspaceId: string, desktop: boolean) {
  const seen: Seen = { readSession: false }
  const authority = requestAuthorityLayer({
    guardDesktop: () => null,
    resolvePrincipal: async (_request, options) => {
      // A desktop credential resolves through the route's read; a cookie session never calls it.
      if (desktop && options.desktopSessionRead) {
        seen.readSession = true
        await options.desktopSessionRead({} as never, {} as never)
      }
      return {
        clearTemporaryCredential: false,
        principal: { kind: 'user', userId: 'user-1' },
        sessionRotated: false,
        temporary: false,
      } as never
    },
    authorize: async (_principal, _permission, _workspaceId, options) => {
      seen.membership = options.membership
      return { allowed: true } as never
    },
  } as never)
  return Effect.runPromiseExit(
    admitWorkspaceRoute(
      new Request('https://adea.example/api/v1/x'),
      'workspace.read',
      workspaceId
    ).pipe(
      Effect.provide(
        Layer.mergeAll(
          authority,
          requestDatabaseLayer(() => ({}) as never)
        )
      )
    )
  ).then((exit) => ({ exit, seen }))
}

describe('workspace route admission (adea#324)', () => {
  test('a desktop session hands the membership it read to the permission check', async () => {
    reads.length = 0
    const { exit, seen } = await admit(WORKSPACE_ID, true)
    expect(Exit.isSuccess(exit)).toBe(true)
    expect(seen.readSession).toBe(true)
    expect(reads).toEqual([`session+membership:${WORKSPACE_ID}`])
    expect(seen.membership).toBe(MEMBERSHIP)
  })

  test('a cookie session leaves the permission check to read the membership itself', async () => {
    reads.length = 0
    const { exit, seen } = await admit(WORKSPACE_ID, false)
    expect(Exit.isSuccess(exit)).toBe(true)
    expect(reads).toEqual([])
    expect(seen.membership).toBeUndefined()
  })

  test('a path id that is not a UUID is not read with the session', async () => {
    reads.length = 0
    const { seen } = await admit('not-a-uuid', true)
    expect(seen.readSession).toBe(false)
    expect(reads).toEqual([])
    expect(seen.membership).toBeUndefined()
  })
})
