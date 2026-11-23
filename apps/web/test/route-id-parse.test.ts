import { describe, expect, mock, test } from 'bun:test'
import { Effect, Exit, Layer } from 'effect'

mock.module('server-only', () => ({}))
const { admitWorkspaceRoute } = await import('../src/server/effect/workspace-route')
const { requestAuthorityLayer } = await import('../src/server/effect/request-authority')
const { requestDatabaseLayer } = await import('../src/server/effect/database')
const { WorkspaceRouteUnavailable } = await import('../src/server/effect/error-catalogue')

// The typed-id contract every id-taking route family shares (adea#284 I2): an invalid path is refused
// before the principal is read, an empty id is refused before the authority check, and a valid id
// reaches the authority as the parsed WorkspaceId, never as the raw path string.
const WORKSPACE_ID = '00000000-0000-4000-8000-0000000000aa'
const principal = { kind: 'user' as const, userId: 'user-1' }

function fakeAuthority(calls: string[], allowed = true) {
  return requestAuthorityLayer({
    guardDesktop: () => null,
    resolvePrincipal: async () => {
      calls.push('resolvePrincipal')
      return {
        clearTemporaryCredential: false,
        principal,
        sessionRotated: false,
        temporary: false,
      } as never
    },
    authorize: async (_principal, _permission, workspaceId) => {
      calls.push(`authorize:${String(workspaceId)}`)
      return { allowed } as never
    },
  } as never)
}

function admit(workspaceId: string, pathIsValid: boolean, calls: string[], allowed = true) {
  const request = new Request('https://adea.example/api/v1/x')
  return Effect.runPromiseExit(
    admitWorkspaceRoute(request, 'workspace.read', workspaceId, pathIsValid).pipe(
      Effect.provide(
        Layer.mergeAll(
          fakeAuthority(calls, allowed),
          requestDatabaseLayer(() => ({}) as never)
        )
      )
    )
  )
}

describe('typed workspace id on the route edge', () => {
  test('an invalid path is refused before the principal is read', async () => {
    const calls: string[] = []
    const exit = await admit(WORKSPACE_ID, false, calls)
    expect(Exit.isFailure(exit)).toBe(true)
    expect(calls).toEqual([])
  })

  test('an empty id reads the principal, then is refused before the authority check', async () => {
    const calls: string[] = []
    const exit = await admit('', true, calls)
    expect(Exit.isFailure(exit)).toBe(true)
    expect(calls).toEqual(['resolvePrincipal'])
  })

  test('a valid id reaches the authority as the parsed workspace id, after the principal', async () => {
    const calls: string[] = []
    const exit = await admit(WORKSPACE_ID, true, calls)
    expect(Exit.isSuccess(exit)).toBe(true)
    expect(calls).toEqual(['resolvePrincipal', `authorize:${WORKSPACE_ID}`])
  })

  test('a denied id is the same unavailable answer', async () => {
    const calls: string[] = []
    const exit = await admit(WORKSPACE_ID, true, calls, false)
    expect(Exit.isFailure(exit)).toBe(true)
    if (Exit.isFailure(exit)) expect(String(exit.cause)).toContain(WorkspaceRouteUnavailable.name)
  })
})

// Per family (adea#285 I2): the id a `$…Id` path names becomes its branded id at admission. The branded
// parsers refuse an empty string and nothing else, so that is the whole contract; a string that is not
// a uuid is not refused here (the store answers it as it always did). Pinned per family.
describe('path ids past the workspace become branded ids at admission', async () => {
  const { admitPathId } = await import('../src/server/effect/workspace-route')
  const { parseAgentId, parseProjectId, parseDeviceId, parseUserId, parseWorkspaceId } =
    await import('@adea-ai/types')
  const families = [
    ['workspace', parseWorkspaceId],
    ['agent', parseAgentId],
    ['project', parseProjectId],
    ['device', parseDeviceId],
    ['user', parseUserId],
  ] as const

  test.each(families)('%s: an empty id is the unavailable answer', async (_family, parse) => {
    const exit = await Effect.runPromiseExit(admitPathId(parse, ''))
    expect(Exit.isFailure(exit)).toBe(true)
    if (Exit.isFailure(exit)) expect(String(exit.cause)).toContain(WorkspaceRouteUnavailable.name)
  })

  test.each(families)('%s: any other string passes through unchanged', async (_family, parse) => {
    for (const value of ['not-a-uuid', ' ', WORKSPACE_ID]) {
      expect(await Effect.runPromise(admitPathId(parse, value))).toBe(value)
    }
  })

  test('the agent and project programs admit their path id', async () => {
    const { readFileSync } = await import('node:fs')
    const agents = readFileSync(
      new URL('../src/server/agent-route-programs.ts', import.meta.url),
      'utf8'
    )
    const projects = readFileSync(
      new URL('../src/server/project-route-programs.ts', import.meta.url),
      'utf8'
    )
    expect(agents.match(/admitPathId\(parseAgentId, agentId\)/g)?.length).toBe(4)
    expect(projects.match(/admitPathId\(parseProjectId, projectId\)/g)?.length).toBe(3)
  })
})
