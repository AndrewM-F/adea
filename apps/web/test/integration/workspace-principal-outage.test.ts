// A desktop API call whose session store cannot answer must not read as "no principal": the
// desktop signs out on a 401 and keeps its session through a 5xx. These tests drive a real
// workspace route with a desktop credential over an in-memory session store that can fail.
import { beforeEach, describe, expect, mock, test } from 'bun:test'

const SHELL_ORIGIN = 'http://127.0.0.1:4789'
const SESSION_ID = '00000000-0000-4000-8000-000000000001'
const WORKSPACE_ID = '00000000-0000-4000-8000-0000000000aa'
const CREDENTIAL = 'c'.repeat(43)

// Set to make the session store fail the way an unreachable database does.
let storeOutage: Error | null = null

mock.module('server-only', () => ({}))
mock.module('@tanstack/solid-router', () => ({
  createFileRoute: (path: string) => (options: unknown) => ({ path, options }),
}))
mock.module('@tanstack/solid-start/server', () => ({
  getRequest: () => undefined,
  setCookie: () => undefined,
}))

const actualDb = await import('@adea-ai/db')

mock.module('../../src/server/database', () => ({ applicationDatabase: () => ({}) }))
mock.module('../../src/server/auth-database', () => ({
  authDatabaseConnectionForRequest: () => undefined,
}))
mock.module('../../src/server/workspace-authorization', () => ({
  authorizeWorkspace: async () => ({ allowed: true }),
}))
mock.module('@adea-ai/db', () => ({
  ...actualDb,
  listTasksForUser: async () => [],
  resolveDesktopSessionRecord: async (_db: unknown, input: { sessionId: string }) => {
    if (storeOutage) throw storeOutage
    return input.sessionId === SESSION_ID
      ? {
          email: null,
          providerExpiresAt: Date.now() + 3_600_000,
          providerSessionId: 'provider-1',
          userId: 'user-1',
        }
      : null
  },
}))

type Handler = (context: { request: Request; params: { workspaceId: string } }) => Promise<Response>
const tasksRoute =
  (await import('../../src/start/routes/api/v1/workspaces/$workspaceId/tasks')) as {
    Route: { options: { server: { handlers: Record<string, Handler> } } }
  }
const { resolveWorkspacePrincipal, WorkspacePrincipalUnavailableError } =
  await import('../../src/server/workspace-principal')

function desktopRequest(sessionId = SESSION_ID) {
  return new Request(`https://octy.ink/api/v1/workspaces/${WORKSPACE_ID}/tasks`, {
    headers: {
      authorization: `Desktop ${CREDENTIAL}`,
      origin: SHELL_ORIGIN,
      'x-adea-client': 'desktop',
      'x-adea-desktop-session': sessionId,
    },
  })
}

const listTasks = (request: Request) =>
  tasksRoute.Route.options.server.handlers.GET!({ request, params: { workspaceId: WORKSPACE_ID } })

beforeEach(() => {
  storeOutage = null
  delete process.env.ADEA_ALLOWED_EMAILS
  delete process.env.DESKTOP_AUTH_TRUSTED_ORIGINS
})

describe('desktop workspace calls during a session store outage', () => {
  test('a known session reads, and an unknown or refused credential is 401', async () => {
    expect((await listTasks(desktopRequest())).status).toBe(200)
    expect((await listTasks(desktopRequest('00000000-0000-4000-8000-000000000002'))).status).toBe(
      401
    )
    const untrusted = new Request(desktopRequest(), { headers: { origin: 'https://evil.example' } })
    expect(await resolveWorkspacePrincipal(untrusted)).toBeNull()
  })

  test('a store that cannot answer is 503, not 401, and keeps its cause out of the body', async () => {
    storeOutage = new Error('connect ECONNREFUSED 127.0.0.1:5432')
    const error = await resolveWorkspacePrincipal(desktopRequest()).catch(
      (caught: unknown) => caught
    )
    expect(error).toBeInstanceOf(WorkspacePrincipalUnavailableError)

    const response = await listTasks(desktopRequest())
    expect(response.status).toBe(503)
    expect(response.headers.get('access-control-allow-origin')).toBe(SHELL_ORIGIN)
    expect(JSON.stringify(await response.json())).not.toContain('ECONNREFUSED')

    // The session survived: once the store is back the same call reads normally.
    storeOutage = null
    expect((await listTasks(desktopRequest())).status).toBe(200)
  })
})
