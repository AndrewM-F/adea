// Pins the project, project-member, agent and group-agent-candidate routes' status, headers and JSON
// body (success and each error path) before the project and agent family moves onto the Effect
// request boundary (adea#286). The DB store calls, the management operations and the principal and
// authorization seams are replaced; the route modules, the request scope, the desktop guard and the
// response helpers are the real ones.
import { withNativeAuthorityPorts } from './helpers/native-authority-ports'
import { beforeEach, describe, expect, mock, spyOn, test } from 'bun:test'
import { Effect } from 'effect'
import type { AgentHqDatabase } from '@adea-ai/db'
import { requestDatabaseLayer } from '../src/server/effect/database'

const WORKSPACE_ID = '00000000-0000-4000-8000-0000000000aa'
const PROJECT_ID = '00000000-0000-4000-8000-0000000000bb'
const USER_ID = '00000000-0000-4000-8000-0000000000cc'
const AGENT_ID = 'agt_pin_1'
const PRINCIPAL = { kind: 'user' as const, userId: 'user-1' }
const DEVICE_PIN = {
  profileId: 'prf_01K8Z0CTYEAD0000000000000A',
  profileVersion: 'pfv_01K8Z0CTYEAD0000000000000C',
}
const FOREIGN_PIN = {
  profileId: 'prf_01K8Z0CTYEAD0000000000000Z',
  profileVersion: 'pfv_01K8Z0CTYEAD0000000000000Z',
}
const PROJECT = { id: PROJECT_ID, name: 'Atlas', iconKey: 'rocket', archived: false }
const MEMBER = { userId: USER_ID, role: 'viewer' }
const AGENT = {
  id: AGENT_ID,
  name: 'Lead',
  profile: { id: DEVICE_PIN.profileId, version: DEVICE_PIN.profileVersion, revision: 3 },
}
const CANDIDATES: unknown[] = []

mock.module('server-only', () => ({}))
// The router's hooks are named here too: a module another test file loads in the same run imports them,
// and a mock that leaves them out fails that file's link step. The real module does not load under bun.
mock.module('@tanstack/solid-router', () => ({
  createFileRoute: (path: string) => (options: unknown) => ({ path, options }),
  useNavigate: () => () => undefined,
  useRouter: () => ({}),
  useSearch: () => ({}),
}))

// What each seam was asked, which of them should fail next, and which permissions are denied.
type Call = { args: unknown[]; name: string }
const calls: Call[] = []
const failures = new Map<string, unknown>()
const deniedPermissions = new Set<string>()
let principalMode: string | null = null
type OpMode = 'ok' | { failure: string } | 'throw'
const opModes = new Map<string, OpMode>()

const actualDb = await import('@adea-ai/db')
const { AgentNotDraftError, AgentRevisionConflictError } = actualDb
const record = (name: string, args: unknown[]) => calls.push({ args, name })
const maybeThrow = (key: string) => {
  if (failures.has(key)) throw failures.get(key)
}

mock.module('@adea-ai/db', () => ({
  ...actualDb,
  assignAgentToProject: async (...args: unknown[]) => {
    record('assignAgentToProject', args)
    maybeThrow('assignProject')
    return { ...AGENT, projectId: PROJECT_ID }
  },
  archiveAgent: async (...args: unknown[]) => {
    record('archiveAgent', args)
    maybeThrow('archiveAgent')
    return undefined
  },
  changeAgentProfile: async (...args: unknown[]) => {
    record('changeAgentProfile', args)
    maybeThrow('changeProfile')
    return { ...AGENT, profile: { ...AGENT.profile, revision: 4 } }
  },
  createAgent: async (...args: unknown[]) => {
    record('createAgent', args)
    maybeThrow('createAgent')
    return AGENT
  },
  enableAgent: async (...args: unknown[]) => {
    record('enableAgent', args)
    maybeThrow('enable')
    return AGENT
  },
  ensureWorkspaceLead: async (...args: unknown[]) => {
    record('ensureWorkspaceLead', args)
    maybeThrow('lead')
    return { agentId: AGENT_ID }
  },
  getAgentForUser: async (...args: unknown[]) => {
    record('getAgentForUser', args)
    maybeThrow('getAgent')
    return failures.has('agentMissing') ? null : AGENT
  },
  getProjectForUser: async (...args: unknown[]) => {
    record('getProjectForUser', args)
    maybeThrow('getProject')
    return failures.has('projectMissing') ? null : PROJECT
  },
  getWorkspaceLeadForUser: async (...args: unknown[]) => {
    record('getWorkspaceLeadForUser', args)
    maybeThrow('lead')
    return { agentId: AGENT_ID }
  },
  listAgentsForUser: async (...args: unknown[]) => {
    record('listAgentsForUser', args)
    maybeThrow('listAgents')
    return [AGENT]
  },
  listAuthorizedGroupAgentCandidates: async (...args: unknown[]) => {
    record('listAuthorizedGroupAgentCandidates', args)
    maybeThrow('candidates')
    return CANDIDATES
  },
  listProjectMembersForUser: async (...args: unknown[]) => {
    record('listProjectMembersForUser', args)
    maybeThrow('listMembers')
    return [MEMBER]
  },
  listProjectsForUser: async (...args: unknown[]) => {
    record('listProjectsForUser', args)
    maybeThrow('listProjects')
    return [PROJECT]
  },
  updateAgentPresentation: async (...args: unknown[]) => {
    record('updateAgentPresentation', args)
    maybeThrow('presentation')
    return { ...AGENT, name: 'Renamed' }
  },
}))

const DATABASE = { label: 'application-database' }
const mockApplicationDatabase = () => {
  record('applicationDatabase', [])
  return DATABASE
}
mock.module('../src/server/database', () => ({
  provideRequestDatabase: <A, E, R>(program: Effect.Effect<A, E, R>) =>
    Effect.provide(
      program,
      requestDatabaseLayer(mockApplicationDatabase as unknown as () => AgentHqDatabase)
    ),
}))

const actualPrincipal = await import('../src/server/workspace-principal')
mock.module(
  '../src/server/workspace-principal',
  withNativeAuthorityPorts(() => ({
    ...actualPrincipal,
    resolveWorkspacePrincipal: async (_request: Request) => {
      record('resolveWorkspacePrincipal', [])
      if (principalMode === 'outage') throw new Error('session store down')
      if (principalMode === 'none') return null
      return {
        clearTemporaryCredential: false,
        principal: PRINCIPAL,
        sessionRotated: false,
        temporary: false,
      }
    },
  }))
)

const actualAuthorization = await import('../src/server/workspace-authorization')
mock.module(
  '../src/server/workspace-authorization',
  withNativeAuthorityPorts(() => ({
    ...actualAuthorization,
    authorizeWorkspace: async (_principal: unknown, permission: string, workspaceId: string) => {
      record('authorizeWorkspace', [permission, workspaceId])
      return { allowed: !deniedPermissions.has(permission) }
    },
  }))
)

const actualComposition = await import('../src/server/management-composition')
const operations = {
  projectArchive: async (input: unknown) => {
    record('projectArchive', [input])
    return outcome('projectArchive', { archived: true })
  },
  projectCreate: async (input: unknown) => {
    record('projectCreate', [input])
    return outcome('projectCreate', PROJECT)
  },
  projectDelete: async (input: unknown) => {
    record('projectDelete', [input])
    return outcome('projectDelete', { deleted: true })
  },
  projectMemberRemove: async (input: unknown) => {
    record('projectMemberRemove', [input])
    return outcome('projectMemberRemove', true)
  },
  projectMemberSet: async (input: unknown) => {
    record('projectMemberSet', [input])
    return outcome('projectMemberSet', MEMBER)
  },
  projectPromote: async (input: unknown) => {
    record('projectPromote', [input])
    return outcome('projectPromote', PROJECT)
  },
  projectReorder: async (input: unknown) => {
    record('projectReorder', [input])
    return outcome('projectReorder', { projectIds: [PROJECT_ID] })
  },
  projectUpdate: async (input: unknown) => {
    record('projectUpdate', [input])
    return outcome('projectUpdate', PROJECT)
  },
  projectVisibilitySet: async (input: unknown) => {
    record('projectVisibilitySet', [input])
    return outcome('projectVisibilitySet', PROJECT)
  },
}
function outcome(name: string, value: unknown) {
  const mode = opModes.get(name) ?? 'ok'
  if (mode === 'throw') throw new Error(`${name} exploded`)
  if (typeof mode === 'object')
    return { ok: false as const, failure: { code: mode.failure, message: 'refused' } }
  return { ok: true as const, value }
}
mock.module(
  '../src/server/management-composition',
  withNativeAuthorityPorts(() => ({
    ...actualComposition,
    applicationManagementOperations: () => operations,
  }))
)

const actualProjectState = await import('../src/server/control-plane-project-state')
const projectStateCalls: unknown[] = []
let projectStateFailure: Error | null = null
mock.module(
  '../src/server/control-plane-project-state',
  withNativeAuthorityPorts(() => ({
    ...actualProjectState,
    initializeControlPlaneProjectState: async (scope: unknown) => {
      projectStateCalls.push(scope)
      if (projectStateFailure) throw projectStateFailure
    },
  }))
)

type Handler = (context: { request: Request; params: Record<string, string> }) => Promise<Response>
type Handlers = Record<string, Handler>
const load = async (path: string) => (await import(path)).Route.options.server.handlers as Handlers

const base = '../src/start/routes/api/v1/workspaces/$workspaceId'
const projectsRoute = await load(`${base}/projects`)
const reorderRoute = await load(`${base}/projects/reorder`)
const projectRoute = await load(`${base}/projects/$projectId`)
const deleteRoute = await load(`${base}/projects/$projectId/delete`)
const restoreRoute = await load(`${base}/projects/$projectId/restore`)
const visibilityRoute = await load(`${base}/projects/$projectId/visibility`)
const projectMembersRoute = await load(`${base}/projects/$projectId/members`)
const projectMemberRoute = await load(`${base}/projects/$projectId/members/$userId`)
const agentsRoute = await load(`${base}/agents`)
const leadRoute = await load(`${base}/agents/lead`)
const agentRoute = await load(`${base}/agents/$agentId`)
const presentationRoute = await load(`${base}/agents/$agentId/presentation`)
const enableRoute = await load(`${base}/agents/$agentId/enable`)
const profileRoute = await load(`${base}/agents/$agentId/profile`)
const agentProjectRoute = await load(`${base}/agents/$agentId/project`)
const candidatesRoute = await load(`${base}/group-agent-candidates`)

type Options = {
  body?: string | unknown
  deny?: string[]
  desktop?: boolean
  fail?: Record<string, unknown>
  headers?: Record<string, string>
  op?: Record<string, OpMode>
  origin?: string
  principal?: 'user' | 'none' | 'outage'
}

function send(method: string, path: string, options: Options = {}): Request {
  const headers = new Headers(options.headers ?? {})
  principalMode = options.principal ?? 'user'
  deniedPermissions.clear()
  for (const permission of options.deny ?? []) deniedPermissions.add(permission)
  if (options.desktop) headers.set('x-adea-client', 'desktop')
  if (options.origin) headers.set('origin', options.origin)
  failures.clear()
  for (const [name, error] of Object.entries(options.fail ?? {})) failures.set(name, error)
  opModes.clear()
  for (const [name, mode] of Object.entries(options.op ?? {})) opModes.set(name, mode)
  let body: string | undefined
  if (options.body !== undefined) {
    headers.set('content-type', 'application/json')
    body = typeof options.body === 'string' ? options.body : JSON.stringify(options.body)
  }
  return new Request(`https://adea.test${path}`, { body, headers, method })
}

async function snapshot(response: Response) {
  return {
    body: await response.json().catch(() => null),
    cacheControl: response.headers.get('cache-control'),
    setCookie: response.headers.get('set-cookie'),
    status: response.status,
  }
}

const projectsPath = `/api/v1/workspaces/${WORKSPACE_ID}/projects`
const projectPath = `${projectsPath}/${PROJECT_ID}`
const membersPath = `${projectPath}/members`
const memberPath = `${membersPath}/${USER_ID}`
const agentsPath = `/api/v1/workspaces/${WORKSPACE_ID}/agents`
const agentPath = `${agentsPath}/${AGENT_ID}`
const params = { workspaceId: WORKSPACE_ID }
const projectParams = { projectId: PROJECT_ID, workspaceId: WORKSPACE_ID }
const agentParams = { agentId: AGENT_ID, workspaceId: WORKSPACE_ID }
const unavailable = { code: 'workspace_unavailable', message: 'Workspace unavailable' }
const invalid = { code: 'invalid_request', message: 'Invalid request' }
const conflict = {
  code: 'project_conflict',
  message: 'Project id already used with different fields',
}

beforeEach(() => {
  calls.length = 0
  projectStateCalls.length = 0
  projectStateFailure = null
})

describe('projects list and create', () => {
  test('GET lists active projects with no-store', async () => {
    const response = await projectsRoute.GET!({
      request: send('GET', projectsPath),
      params,
    })
    expect(await snapshot(response)).toEqual({
      body: [PROJECT],
      cacheControl: 'private, no-store',
      setCookie: null,
      status: 200,
    })
    expect(calls.find((call) => call.name === 'listProjectsForUser')?.args[2]).toBe(PRINCIPAL)
  })

  test('GET includeArchived=true reads archived projects too', async () => {
    const response = await projectsRoute.GET!({
      request: send('GET', `${projectsPath}?includeArchived=true`),
      params,
    })
    expect(response.status).toBe(200)
    expect(calls.find((call) => call.name === 'listProjectsForUser')?.args[3]).toEqual({
      includeArchived: true,
    })
  })

  test('GET refuses unknown or malformed query parameters', async () => {
    for (const query of ['?other=1', '?includeArchived=yes']) {
      const response = await projectsRoute.GET!({
        request: send('GET', `${projectsPath}${query}`),
        params,
      })
      expect(await snapshot(response)).toEqual({
        body: invalid,
        cacheControl: null,
        setCookie: null,
        status: 400,
      })
    }
  })

  test('GET answers 401 without a principal and 404 without read permission', async () => {
    const anonymous = await projectsRoute.GET!({
      request: send('GET', projectsPath, { principal: 'none' }),
      params,
    })
    expect(await snapshot(anonymous)).toMatchObject({ body: unavailable, status: 401 })
    const denied = await projectsRoute.GET!({
      request: send('GET', projectsPath, { deny: ['workspace.read'] }),
      params,
    })
    expect(await snapshot(denied)).toMatchObject({ body: unavailable, status: 404 })
  })

  test('POST creates a project, answers 201 and initializes project state after the response', async () => {
    const response = await projectsRoute.POST!({
      request: send('POST', projectsPath, {
        body: { iconKey: ' rocket ', name: ' Atlas ' },
      }),
      params,
    })
    expect(await snapshot(response)).toEqual({
      body: { project: PROJECT },
      cacheControl: null,
      setCookie: null,
      status: 201,
    })
    expect(calls.find((call) => call.name === 'projectCreate')?.args[0]).toEqual({
      iconKey: 'rocket',
      name: 'Atlas',
      principal: PRINCIPAL,
      workspaceId: WORKSPACE_ID,
    })
    await Promise.resolve()
    expect(projectStateCalls.length).toBe(1)
  })

  test('POST logs a failed project-state initialization as a background failure, never silently', async () => {
    projectStateFailure = new Error('control plane unreachable')
    const errors = spyOn(console, 'error').mockImplementation(() => undefined)
    try {
      const response = await projectsRoute.POST!({
        request: send('POST', projectsPath, {
          body: { iconKey: 'rocket', name: 'Atlas' },
        }),
        params,
      })
      expect(response.status).toBe(201)
      // The background step runs after the response; give it a few turns to settle.
      for (let turn = 0; turn < 20 && errors.mock.calls.length === 0; turn += 1) {
        await new Promise((resolve) => setTimeout(resolve, 5))
      }
      const logged = errors.mock.calls.map((args) => String(args[0]))
      expect(
        logged.some(
          (line) =>
            line.includes('"event":"background_task_failure"') &&
            line.includes('"task":"control-plane-project-state"')
        )
      ).toBe(true)
    } finally {
      errors.mockRestore()
    }
  })

  test('POST rethrows a null body as a defect, as the handler always did', async () => {
    await expect(
      projectsRoute.POST!({
        request: send('POST', projectsPath, { body: 'null' }),
        params,
      })
    ).rejects.toThrow()
  })

  test('POST refuses bad JSON, bad fields and an unknown lowercase-only id', async () => {
    const cases: Array<string | Record<string, unknown>> = [
      '{not json',
      { iconKey: 'rocket', name: '' },
      { iconKey: '', name: 'Atlas' },
      { iconKey: 'rocket', name: 'x'.repeat(81) },
      { iconKey: 'rocket', name: 'Atlas', id: 'NOT A PROJECT ID' },
      { iconKey: 'rocket', name: 'Atlas', sourceKind: 'not-a-kind' },
    ]
    for (const body of cases) {
      const response = await projectsRoute.POST!({
        request: send('POST', projectsPath, { body }),
        params,
      })
      expect(await snapshot(response)).toEqual({
        body: invalid,
        cacheControl: null,
        setCookie: null,
        status: 400,
      })
    }
    expect(calls.some((call) => call.name === 'projectCreate')).toBe(false)
  })

  test('POST maps conflict to 409 and unavailable or forbidden to 404', async () => {
    const valid = { iconKey: 'rocket', name: 'Atlas' }
    const cases: Array<[string, unknown, number]> = [
      ['conflict', conflict, 409],
      ['unavailable', unavailable, 404],
      ['forbidden', unavailable, 404],
    ]
    for (const [code, body, status] of cases) {
      const response = await projectsRoute.POST!({
        request: send('POST', projectsPath, {
          body: valid,
          op: { projectCreate: { failure: code } },
        }),
        params,
      })
      expect(await snapshot(response)).toEqual({
        body,
        cacheControl: null,
        setCookie: null,
        status,
      })
    }
  })

  test('POST rethrows an unclassified creation failure as a defect', async () => {
    await expect(
      projectsRoute.POST!({
        request: send('POST', projectsPath, {
          body: { iconKey: 'rocket', name: 'Atlas' },
          op: { projectCreate: { failure: 'other' } },
        }),
        params,
      })
    ).rejects.toThrow('Project creation failed')
  })

  test('POST answers 404 without the update permission and 401 without a principal', async () => {
    const denied = await projectsRoute.POST!({
      request: send('POST', projectsPath, {
        body: { iconKey: 'rocket', name: 'Atlas' },
        deny: ['workspace.update'],
      }),
      params,
    })
    expect(await snapshot(denied)).toMatchObject({ body: unavailable, status: 404 })
    const anonymous = await projectsRoute.POST!({
      request: send('POST', projectsPath, { body: {}, principal: 'none' }),
      params,
    })
    expect(await snapshot(anonymous)).toMatchObject({ body: unavailable, status: 401 })
  })

  test('POST authorizes before it resolves Control Plane scope or creates the project', async () => {
    const denied = await projectsRoute.POST!({
      request: send('POST', projectsPath, {
        body: { iconKey: 'rocket', name: 'Atlas' },
        deny: ['workspace.update'],
      }),
      params,
    })
    expect(await snapshot(denied)).toMatchObject({ body: unavailable, status: 404 })
    await Promise.resolve()
    expect(calls.map((call) => call.name)).not.toContain('projectCreate')
    expect(projectStateCalls).toEqual([])
    expect(calls.find((call) => call.name === 'authorizeWorkspace')?.args[0]).toBe(
      'workspace.update'
    )
  })

  test('a desktop request from an untrusted origin is refused by the guard', async () => {
    const response = await projectsRoute.GET!({
      request: send('GET', projectsPath, { desktop: true, origin: 'https://evil.test' }),
      params,
    })
    expect(response.status).toBe(403)
    expect(calls.some((call) => call.name === 'resolveWorkspacePrincipal')).toBe(false)
  })

  test('a principal outage rejects the request', async () => {
    await expect(
      projectsRoute.GET!({ request: send('GET', projectsPath, { principal: 'outage' }), params })
    ).rejects.toThrow('session store down')
  })

  test('OPTIONS answers the desktop preflight', async () => {
    const response = await projectsRoute.OPTIONS!({
      request: send('OPTIONS', projectsPath),
      params,
    })
    // A preflight without a desktop origin is refused by the desktop guard.
    expect(response.status).toBe(403)
  })
})

describe('project reorder', () => {
  test('POST reorders and answers 200', async () => {
    const response = await reorderRoute.POST!({
      request: send('POST', `${projectsPath}/reorder`, { body: { projectIds: [PROJECT_ID] } }),
      params,
    })
    expect(await snapshot(response)).toEqual({
      body: { projectIds: [PROJECT_ID] },
      cacheControl: null,
      setCookie: null,
      status: 200,
    })
  })

  test('POST rethrows a null body as a defect, as the handler always did', async () => {
    await expect(
      reorderRoute.POST!({
        request: send('POST', `${projectsPath}/reorder`, { body: 'null' }),
        params,
      })
    ).rejects.toThrow()
  })

  test('POST refuses a non-array or blank id list', async () => {
    for (const body of [{ projectIds: 'x' }, { projectIds: ['  '] }, { projectIds: [1] }, '[]']) {
      const response = await reorderRoute.POST!({
        request: send('POST', `${projectsPath}/reorder`, { body }),
        params,
      })
      expect(await snapshot(response)).toMatchObject({ body: invalid, status: 400 })
    }
  })

  test('POST maps a stale revision to 400 and other refusals to 404', async () => {
    const stale = await reorderRoute.POST!({
      request: send('POST', `${projectsPath}/reorder`, {
        body: { projectIds: [PROJECT_ID] },
        op: { projectReorder: { failure: 'stale_revision' } },
      }),
      params,
    })
    expect(await snapshot(stale)).toMatchObject({ body: invalid, status: 400 })
    const forbidden = await reorderRoute.POST!({
      request: send('POST', `${projectsPath}/reorder`, {
        body: { projectIds: [PROJECT_ID] },
        op: { projectReorder: { failure: 'forbidden' } },
      }),
      params,
    })
    expect(await snapshot(forbidden)).toMatchObject({ body: unavailable, status: 404 })
  })
})

describe('project read, update, archive', () => {
  test('GET returns the project with no-store', async () => {
    const response = await projectRoute.GET!({
      request: send('GET', projectPath),
      params: projectParams,
    })
    expect(await snapshot(response)).toEqual({
      body: { project: PROJECT },
      cacheControl: 'private, no-store',
      setCookie: null,
      status: 200,
    })
  })

  test('GET answers 404 for a missing project or missing read permission', async () => {
    const missing = await projectRoute.GET!({
      request: send('GET', projectPath, { fail: { projectMissing: true } }),
      params: projectParams,
    })
    expect(await snapshot(missing)).toMatchObject({ body: unavailable, status: 404 })
    const denied = await projectRoute.GET!({
      request: send('GET', projectPath, { deny: ['workspace.read'] }),
      params: projectParams,
    })
    expect(await snapshot(denied)).toMatchObject({ body: unavailable, status: 404 })
  })

  test('GET surfaces a database failure as a defect', async () => {
    await expect(
      projectRoute.GET!({
        request: send('GET', projectPath, { fail: { getProject: new Error('db down') } }),
        params: projectParams,
      })
    ).rejects.toThrow('db down')
  })

  test('PATCH updates the project and answers 200', async () => {
    const response = await projectRoute.PATCH!({
      request: send('PATCH', projectPath, { body: { name: ' Renamed ' } }),
      params: projectParams,
    })
    expect(await snapshot(response)).toEqual({
      body: { project: PROJECT },
      cacheControl: null,
      setCookie: null,
      status: 200,
    })
    expect(calls.find((call) => call.name === 'projectUpdate')?.args[0]).toMatchObject({
      name: 'Renamed',
      projectId: PROJECT_ID,
    })
  })

  test('PATCH refuses non-object bodies, empty updates and bad fields', async () => {
    const cases: unknown[] = [
      'null',
      '[]',
      '"text"',
      {},
      { name: 1 },
      { name: '' },
      { iconKey: '' },
      { name: 'x'.repeat(81) },
      { accent: 'not-an-accent' },
      { sourceKind: 'not-a-kind' },
    ]
    for (const body of cases) {
      const response = await projectRoute.PATCH!({
        request: send('PATCH', projectPath, { body }),
        params: projectParams,
      })
      expect(await snapshot(response)).toEqual({
        body: invalid,
        cacheControl: null,
        setCookie: null,
        status: 400,
      })
    }
  })

  test('PATCH maps unavailable and forbidden to 404 and rethrows other failures', async () => {
    for (const code of ['unavailable', 'forbidden']) {
      const response = await projectRoute.PATCH!({
        request: send('PATCH', projectPath, {
          body: { name: 'Renamed' },
          op: { projectUpdate: { failure: code } },
        }),
        params: projectParams,
      })
      expect(await snapshot(response)).toMatchObject({ body: unavailable, status: 404 })
    }
    await expect(
      projectRoute.PATCH!({
        request: send('PATCH', projectPath, {
          body: { name: 'Renamed' },
          op: { projectUpdate: { failure: 'other' } },
        }),
        params: projectParams,
      })
    ).rejects.toThrow('Project update failed')
  })

  test('DELETE archives the project and answers archived true', async () => {
    const response = await projectRoute.DELETE!({
      request: send('DELETE', projectPath),
      params: projectParams,
    })
    expect(await snapshot(response)).toEqual({
      body: { archived: true },
      cacheControl: null,
      setCookie: null,
      status: 200,
    })
  })

  test('DELETE answers 404 when the archive is refused', async () => {
    const response = await projectRoute.DELETE!({
      request: send('DELETE', projectPath, { op: { projectArchive: { failure: 'forbidden' } } }),
      params: projectParams,
    })
    expect(await snapshot(response)).toMatchObject({ body: unavailable, status: 404 })
  })
})

describe('project soft-delete, restore and visibility', () => {
  test('POST delete soft-deletes and answers deleted true', async () => {
    const response = await deleteRoute.POST!({
      request: send('POST', `${projectPath}/delete`),
      params: projectParams,
    })
    expect(await snapshot(response)).toMatchObject({ body: { deleted: true }, status: 200 })
  })

  test('POST delete answers 404 when refused and 401 without a principal', async () => {
    const refused = await deleteRoute.POST!({
      request: send('POST', `${projectPath}/delete`, {
        op: { projectDelete: { failure: 'unavailable' } },
      }),
      params: projectParams,
    })
    expect(await snapshot(refused)).toMatchObject({ body: unavailable, status: 404 })
    const anonymous = await deleteRoute.POST!({
      request: send('POST', `${projectPath}/delete`, { principal: 'none' }),
      params: projectParams,
    })
    expect(await snapshot(anonymous)).toMatchObject({ body: unavailable, status: 401 })
  })

  test('POST restore promotes at the confirmed revision and answers 200', async () => {
    const response = await restoreRoute.POST!({
      request: send('POST', `${projectPath}/restore`, {
        body: { confirmed: true, expectedVersion: 2 },
      }),
      params: projectParams,
    })
    expect(await snapshot(response)).toEqual({
      body: { project: PROJECT },
      cacheControl: null,
      setCookie: null,
      status: 200,
    })
    expect(calls.find((call) => call.name === 'projectPromote')?.args[0]).toMatchObject({
      confirmed: true,
      expectedVersion: 2,
    })
  })

  test('POST restore refuses unconfirmed or malformed bodies before the executor', async () => {
    const cases: unknown[] = [
      { confirmed: false, expectedVersion: 2 },
      { confirmed: true, expectedVersion: 0 },
      { confirmed: true, expectedVersion: 1.5 },
      { confirmed: true },
      [],
      'null',
    ]
    for (const body of cases) {
      const response = await restoreRoute.POST!({
        request: send('POST', `${projectPath}/restore`, { body }),
        params: projectParams,
      })
      expect(await snapshot(response)).toMatchObject({ body: invalid, status: 400 })
    }
    expect(calls.some((call) => call.name === 'projectPromote')).toBe(false)
  })

  test('POST restore maps stale and conflict to 409 and other refusals to 404', async () => {
    const body = { confirmed: true, expectedVersion: 2 }
    for (const code of ['stale_revision', 'conflict']) {
      const response = await restoreRoute.POST!({
        request: send('POST', `${projectPath}/restore`, {
          body,
          op: { projectPromote: { failure: code } },
        }),
        params: projectParams,
      })
      expect(await snapshot(response)).toMatchObject({
        body: { code: 'project_conflict', message: 'refused' },
        status: 409,
      })
    }
    const refused = await restoreRoute.POST!({
      request: send('POST', `${projectPath}/restore`, {
        body,
        op: { projectPromote: { failure: 'forbidden' } },
      }),
      params: projectParams,
    })
    expect(await snapshot(refused)).toMatchObject({ body: unavailable, status: 404 })
  })

  test('PATCH visibility sets the scope and answers 200', async () => {
    const response = await visibilityRoute.PATCH!({
      request: send('PATCH', `${projectPath}/visibility`, { body: { visibility: 'members' } }),
      params: projectParams,
    })
    expect(await snapshot(response)).toMatchObject({ body: { project: PROJECT }, status: 200 })
  })

  test('PATCH visibility refuses a non-UUID project, extra keys and unknown values', async () => {
    const badId = await visibilityRoute.PATCH!({
      request: send('PATCH', `/api/v1/workspaces/${WORKSPACE_ID}/projects/not-a-uuid/visibility`, {
        body: { visibility: 'members' },
      }),
      params: { projectId: 'not-a-uuid', workspaceId: WORKSPACE_ID },
    })
    expect(await snapshot(badId)).toMatchObject({ body: unavailable, status: 404 })
    for (const body of [{ visibility: 'public' }, { visibility: 'members', extra: 1 }, '[]']) {
      const response = await visibilityRoute.PATCH!({
        request: send('PATCH', `${projectPath}/visibility`, { body }),
        params: projectParams,
      })
      expect(await snapshot(response)).toMatchObject({ body: invalid, status: 400 })
    }
  })

  test('PATCH visibility maps unavailable to 404 and rethrows other failures', async () => {
    const refused = await visibilityRoute.PATCH!({
      request: send('PATCH', `${projectPath}/visibility`, {
        body: { visibility: 'members' },
        op: { projectVisibilitySet: { failure: 'forbidden' } },
      }),
      params: projectParams,
    })
    expect(await snapshot(refused)).toMatchObject({ body: unavailable, status: 404 })
    await expect(
      visibilityRoute.PATCH!({
        request: send('PATCH', `${projectPath}/visibility`, {
          body: { visibility: 'members' },
          op: { projectVisibilitySet: { failure: 'other' } },
        }),
        params: projectParams,
      })
    ).rejects.toThrow('Project visibility update failed')
  })
})

describe('project members', () => {
  test('GET lists members with no-store', async () => {
    const response = await projectMembersRoute.GET!({
      request: send('GET', membersPath),
      params: projectParams,
    })
    expect(await snapshot(response)).toEqual({
      body: { members: [MEMBER] },
      cacheControl: 'private, no-store',
      setCookie: null,
      status: 200,
    })
  })

  test('GET answers 404 for a non-UUID project or missing read permission', async () => {
    const badId = await projectMembersRoute.GET!({
      request: send('GET', membersPath),
      params: { projectId: 'nope', workspaceId: WORKSPACE_ID },
    })
    expect(await snapshot(badId)).toMatchObject({ body: unavailable, status: 404 })
    const denied = await projectMembersRoute.GET!({
      request: send('GET', membersPath, { deny: ['workspace.read'] }),
      params: projectParams,
    })
    expect(await snapshot(denied)).toMatchObject({ body: unavailable, status: 404 })
  })

  test('GET maps a read-only sharing error to 403 and rethrows unknown errors', async () => {
    const readOnly = await projectMembersRoute.GET!({
      request: send('GET', membersPath, { fail: { listMembers: new Error('Project read-only') } }),
      params: projectParams,
    })
    expect(await snapshot(readOnly)).toEqual({
      body: { code: 'project_read_only', message: 'Project read-only' },
      cacheControl: null,
      setCookie: null,
      status: 403,
    })
    const forbidden = await projectMembersRoute.GET!({
      request: send('GET', membersPath, {
        fail: { listMembers: new Error('Project sharing forbidden') },
      }),
      params: projectParams,
    })
    expect(await snapshot(forbidden)).toMatchObject({ body: unavailable, status: 404 })
    await expect(
      projectMembersRoute.GET!({
        request: send('GET', membersPath, { fail: { listMembers: new Error('boom') } }),
        params: projectParams,
      })
    ).rejects.toThrow('boom')
  })

  test('PUT sets a member role and answers 200', async () => {
    const response = await projectMemberRoute.PUT!({
      request: send('PUT', memberPath, { body: { role: 'editor' } }),
      params: { projectId: PROJECT_ID, userId: USER_ID, workspaceId: WORKSPACE_ID },
    })
    expect(await snapshot(response)).toMatchObject({ body: { member: MEMBER }, status: 200 })
  })

  test('PUT refuses a bad role, extra keys or non-UUID ids', async () => {
    const memberParams = { projectId: PROJECT_ID, userId: USER_ID, workspaceId: WORKSPACE_ID }
    for (const body of [{ role: 'owner' }, { role: 'viewer', extra: 1 }, '[]']) {
      const response = await projectMemberRoute.PUT!({
        request: send('PUT', memberPath, { body }),
        params: memberParams,
      })
      expect(await snapshot(response)).toMatchObject({ body: invalid, status: 400 })
    }
    const badUser = await projectMemberRoute.PUT!({
      request: send('PUT', memberPath, { body: { role: 'viewer' } }),
      params: { projectId: PROJECT_ID, userId: 'nope', workspaceId: WORKSPACE_ID },
    })
    expect(await snapshot(badUser)).toMatchObject({ body: unavailable, status: 404 })
  })

  test('PUT maps unavailable to 404 and rethrows other failures', async () => {
    const memberParams = { projectId: PROJECT_ID, userId: USER_ID, workspaceId: WORKSPACE_ID }
    const refused = await projectMemberRoute.PUT!({
      request: send('PUT', memberPath, {
        body: { role: 'viewer' },
        op: { projectMemberSet: { failure: 'unavailable' } },
      }),
      params: memberParams,
    })
    expect(await snapshot(refused)).toMatchObject({ body: unavailable, status: 404 })
    await expect(
      projectMemberRoute.PUT!({
        request: send('PUT', memberPath, {
          body: { role: 'viewer' },
          op: { projectMemberSet: { failure: 'other' } },
        }),
        params: memberParams,
      })
    ).rejects.toThrow('Project member update failed')
  })

  test('DELETE removes a member and answers removed', async () => {
    const response = await projectMemberRoute.DELETE!({
      request: send('DELETE', memberPath),
      params: { projectId: PROJECT_ID, userId: USER_ID, workspaceId: WORKSPACE_ID },
    })
    expect(await snapshot(response)).toEqual({
      body: { removed: true },
      cacheControl: null,
      setCookie: null,
      status: 200,
    })
  })

  test('DELETE maps forbidden to 404 and rethrows other failures', async () => {
    const memberParams = { projectId: PROJECT_ID, userId: USER_ID, workspaceId: WORKSPACE_ID }
    const refused = await projectMemberRoute.DELETE!({
      request: send('DELETE', memberPath, {
        op: { projectMemberRemove: { failure: 'forbidden' } },
      }),
      params: memberParams,
    })
    expect(await snapshot(refused)).toMatchObject({ body: unavailable, status: 404 })
    await expect(
      projectMemberRoute.DELETE!({
        request: send('DELETE', memberPath, { op: { projectMemberRemove: { failure: 'other' } } }),
        params: memberParams,
      })
    ).rejects.toThrow('Project member removal failed')
  })
})

describe('agents', () => {
  test('GET lists agents with availability checked and no-store', async () => {
    const response = await agentsRoute.GET!({ request: send('GET', agentsPath), params })
    const body = (await response.json()) as Array<{ profile: { state: string } }>
    expect(response.status).toBe(200)
    expect(response.headers.get('cache-control')).toBe('private, no-store')
    expect(body).toHaveLength(1)
    expect(body[0]?.profile.state).toBe('available')
  })

  test('GET answers 404 without read permission and rethrows a listing failure', async () => {
    const denied = await agentsRoute.GET!({
      request: send('GET', agentsPath, { deny: ['workspace.read'] }),
      params,
    })
    expect(await snapshot(denied)).toMatchObject({ body: unavailable, status: 404 })
    await expect(
      agentsRoute.GET!({
        request: send('GET', agentsPath, { fail: { listAgents: new Error('list down') } }),
        params,
      })
    ).rejects.toThrow('list down')
  })

  test('POST creates an agent from a device-lead pin and answers 201', async () => {
    const response = await agentsRoute.POST!({
      request: send('POST', agentsPath, {
        body: { name: 'Lead', ...DEVICE_PIN },
      }),
      params,
    })
    expect(response.status).toBe(201)
    expect(await response.json()).toEqual(
      expect.objectContaining({ agent: expect.objectContaining({ id: AGENT_ID }) })
    )
  })

  test('POST refuses unknown keys, a blank name, a malformed body and an oversize body', async () => {
    const cases: string[] = [
      '{nope',
      JSON.stringify({ name: '  ', ...DEVICE_PIN }),
      JSON.stringify({ name: 'Lead', ...DEVICE_PIN, extra: true }),
      JSON.stringify({ name: 'Lead' }),
      JSON.stringify({ name: 'Lead', ...DEVICE_PIN, roleSummary: 'x'.repeat(70_000) }),
    ]
    for (const body of cases) {
      const response = await agentsRoute.POST!({
        request: send('POST', agentsPath, { body }),
        params,
      })
      expect(await snapshot(response)).toMatchObject({ body: invalid, status: 400 })
    }
    expect(calls.some((call) => call.name === 'createAgent')).toBe(false)
  })

  test('POST answers a foreign profile pin with the control-plane refusal', async () => {
    const response = await agentsRoute.POST!({
      request: send('POST', agentsPath, { body: { name: 'Lead', ...FOREIGN_PIN } }),
      params,
    })
    expect(await snapshot(response)).toEqual({
      body: { code: 'CONTROL_PLANE_UNAVAILABLE', message: 'Control Plane is unavailable' },
      cacheControl: 'private, no-store',
      setCookie: null,
      status: 503,
    })
    expect(calls.some((call) => call.name === 'createAgent')).toBe(false)
  })

  test('POST answers 404 when the store refuses and 404 without update permission', async () => {
    const refused = await agentsRoute.POST!({
      request: send('POST', agentsPath, {
        body: { name: 'Lead', ...DEVICE_PIN },
        fail: { createAgent: new Error('insert failed') },
      }),
      params,
    })
    expect(await snapshot(refused)).toMatchObject({ body: unavailable, status: 404 })
    const denied = await agentsRoute.POST!({
      request: send('POST', agentsPath, {
        body: { name: 'Lead', ...DEVICE_PIN },
        deny: ['workspace.update'],
      }),
      params,
    })
    expect(await snapshot(denied)).toMatchObject({ body: unavailable, status: 404 })
  })

  test('GET agent returns the agent with no-store and 404 when missing', async () => {
    const found = await agentRoute.GET!({ request: send('GET', agentPath), params: agentParams })
    expect(await snapshot(found)).toMatchObject({
      cacheControl: 'private, no-store',
      status: 200,
    })
    const missing = await agentRoute.GET!({
      request: send('GET', agentPath, { fail: { agentMissing: true } }),
      params: agentParams,
    })
    expect(await snapshot(missing)).toMatchObject({ body: unavailable, status: 404 })
  })

  test('DELETE archives the agent and answers archived true', async () => {
    const response = await agentRoute.DELETE!({
      request: send('DELETE', agentPath),
      params: agentParams,
    })
    expect(await snapshot(response)).toEqual({
      body: { archived: true },
      cacheControl: null,
      setCookie: null,
      status: 200,
    })
  })

  test('DELETE answers 404 when the archive fails and 401 without a principal', async () => {
    const refused = await agentRoute.DELETE!({
      request: send('DELETE', agentPath, { fail: { archiveAgent: new Error('locked') } }),
      params: agentParams,
    })
    expect(await snapshot(refused)).toMatchObject({ body: unavailable, status: 404 })
    const anonymous = await agentRoute.DELETE!({
      request: send('DELETE', agentPath, { principal: 'none' }),
      params: agentParams,
    })
    expect(await snapshot(anonymous)).toMatchObject({ body: unavailable, status: 401 })
  })

  test('GET lists drafts with the roster, so an imported setup can be reviewed (adea#443)', async () => {
    await agentsRoute.GET!({ request: send('GET', agentsPath), params })
    const listed = calls.find((call) => call.name === 'listAgentsForUser')
    expect(listed?.args[3]).toEqual({ includeDrafts: true })
  })

  test('POST makes a draft under the request key, so a repeated submit answers the same agent', async () => {
    const response = await agentsRoute.POST!({
      request: send('POST', agentsPath, {
        body: { name: 'Imported', ...DEVICE_PIN, draft: true },
        headers: { 'idempotency-key': 'setup-1' },
      }),
      params,
    })
    expect(response.status).toBe(201)
    const created = calls.find((call) => call.name === 'createAgent')
    expect(created?.args[3]).toMatchObject({ draft: true, creationKey: 'setup-1' })
  })

  test('POST refuses a non-boolean draft and a blank or oversize key', async () => {
    for (const [body, key] of [
      [{ name: 'Imported', ...DEVICE_PIN, draft: 'yes' }, undefined],
      [{ name: 'Imported', ...DEVICE_PIN, draft: true }, ' '],
      [{ name: 'Imported', ...DEVICE_PIN, draft: true }, 'k'.repeat(129)],
    ] as const) {
      const response = await agentsRoute.POST!({
        request: send('POST', agentsPath, {
          body,
          ...(key !== undefined ? { headers: { 'idempotency-key': key } } : {}),
        }),
        params,
      })
      expect(await snapshot(response)).toMatchObject({ body: invalid, status: 400 })
    }
    expect(calls.some((call) => call.name === 'createAgent')).toBe(false)
  })

  test('POST enable turns a draft on against the reviewed revision', async () => {
    const response = await enableRoute.POST!({
      request: send('POST', `${agentPath}/enable`, { body: { expectedRevision: 1 } }),
      params: agentParams,
    })
    expect(response.status).toBe(200)
    const enabled = calls.find((call) => call.name === 'enableAgent')
    expect(enabled?.args.slice(1)).toEqual([WORKSPACE_ID, AGENT_ID, PRINCIPAL, 1])
  })

  test('POST enable refuses a malformed body, and answers 409 for a stale revision or a non-draft', async () => {
    for (const body of ['{nope', {}, { expectedRevision: -1 }, { expectedRevision: 1, x: 1 }]) {
      const response = await enableRoute.POST!({
        request: send('POST', `${agentPath}/enable`, { body }),
        params: agentParams,
      })
      expect(await snapshot(response)).toMatchObject({ body: invalid, status: 400 })
    }
    for (const error of [new AgentRevisionConflictError(), new AgentNotDraftError()]) {
      const response = await enableRoute.POST!({
        request: send('POST', `${agentPath}/enable`, {
          body: { expectedRevision: 1 },
          fail: { enable: error },
        }),
        params: agentParams,
      })
      expect(response.status).toBe(409)
    }
    const denied = await enableRoute.POST!({
      request: send('POST', `${agentPath}/enable`, {
        body: { expectedRevision: 1 },
        deny: ['workspace.update'],
      }),
      params: agentParams,
    })
    expect(await snapshot(denied)).toMatchObject({ body: unavailable, status: 404 })
  })

  test('PATCH presentation updates the agent and answers 200', async () => {
    const response = await presentationRoute.PATCH!({
      request: send('PATCH', `${agentPath}/presentation`, {
        body: { expectedRevision: 3, name: 'Renamed' },
      }),
      params: agentParams,
    })
    expect(await snapshot(response)).toMatchObject({
      body: { agent: { name: 'Renamed' } },
      status: 200,
    })
  })

  test('PATCH presentation refuses an unparseable or empty change', async () => {
    for (const body of ['{nope', { expectedRevision: 3 }, { expectedRevision: -1, name: 'x' }]) {
      const response = await presentationRoute.PATCH!({
        request: send('PATCH', `${agentPath}/presentation`, { body }),
        params: agentParams,
      })
      expect(await snapshot(response)).toMatchObject({ body: invalid, status: 400 })
    }
  })

  test('PATCH presentation refuses an oversize declared body', async () => {
    const response = await presentationRoute.PATCH!({
      request: send('PATCH', `${agentPath}/presentation`, {
        body: { expectedRevision: 3, name: 'x' },
        headers: { 'content-length': '20000' },
      }),
      params: agentParams,
    })
    expect(await snapshot(response)).toMatchObject({ body: invalid, status: 400 })
  })

  test('PATCH presentation answers 409 on a revision conflict and 404 otherwise', async () => {
    const conflicted = await presentationRoute.PATCH!({
      request: send('PATCH', `${agentPath}/presentation`, {
        body: { expectedRevision: 3, name: 'Renamed' },
        fail: { presentation: new AgentRevisionConflictError() },
      }),
      params: agentParams,
    })
    expect(await snapshot(conflicted)).toEqual({
      body: { code: 'AGENT_REVISION_CONFLICT', message: 'Agent changed; refresh and retry' },
      cacheControl: null,
      setCookie: null,
      status: 409,
    })
    const failed = await presentationRoute.PATCH!({
      request: send('PATCH', `${agentPath}/presentation`, {
        body: { expectedRevision: 3, name: 'Renamed' },
        fail: { presentation: new Error('store down') },
      }),
      params: agentParams,
    })
    expect(await snapshot(failed)).toMatchObject({ body: unavailable, status: 404 })
  })

  test('PATCH presentation answers 404 without update permission', async () => {
    const response = await presentationRoute.PATCH!({
      request: send('PATCH', `${agentPath}/presentation`, {
        body: { expectedRevision: 3, name: 'Renamed' },
        deny: ['workspace.update'],
      }),
      params: agentParams,
    })
    expect(await snapshot(response)).toMatchObject({ body: unavailable, status: 404 })
  })

  test('PATCH agent project assigns the agent and answers 200', async () => {
    const response = await agentProjectRoute.POST!({
      request: send('POST', `${agentPath}/project`, {
        body: { expectedRevision: 3, projectId: PROJECT_ID },
      }),
      params: agentParams,
    })
    expect(await snapshot(response)).toMatchObject({
      body: { agent: { projectId: PROJECT_ID } },
      status: 200,
    })
  })

  test('POST agent project refuses malformed changes and maps failures', async () => {
    for (const body of [
      '{nope',
      { expectedRevision: 3, projectId: '  ' },
      { projectId: PROJECT_ID },
    ]) {
      const response = await agentProjectRoute.POST!({
        request: send('POST', `${agentPath}/project`, { body }),
        params: agentParams,
      })
      expect(await snapshot(response)).toMatchObject({ body: invalid, status: 400 })
    }
    const conflicted = await agentProjectRoute.POST!({
      request: send('POST', `${agentPath}/project`, {
        body: { expectedRevision: 3, projectId: PROJECT_ID },
        fail: { assignProject: new AgentRevisionConflictError() },
      }),
      params: agentParams,
    })
    expect(await snapshot(conflicted)).toMatchObject({
      body: { code: 'AGENT_REVISION_CONFLICT' },
      status: 409,
    })
    const failed = await agentProjectRoute.POST!({
      request: send('POST', `${agentPath}/project`, {
        body: { expectedRevision: 3, projectId: PROJECT_ID },
        fail: { assignProject: new Error('store down') },
      }),
      params: agentParams,
    })
    expect(await snapshot(failed)).toMatchObject({ body: unavailable, status: 404 })
  })
})

describe('agent profile change', () => {
  const profilePath = `${agentPath}/profile`

  test('POST changes the profile at the observed revision and answers 200 no-store', async () => {
    const response = await profileRoute.POST!({
      request: send('POST', profilePath, { body: { ...DEVICE_PIN, expectedRevision: 3 } }),
      params: agentParams,
    })
    expect(await snapshot(response)).toMatchObject({
      body: { agent: { profile: { revision: 4 } } },
      cacheControl: 'private, no-store',
      status: 200,
    })
  })

  test('POST answers 409 on a stale revision without writing', async () => {
    const response = await profileRoute.POST!({
      request: send('POST', profilePath, { body: { ...DEVICE_PIN, expectedRevision: 2 } }),
      params: agentParams,
    })
    expect(await snapshot(response)).toEqual({
      body: { code: 'AGENT_PROFILE_CONFLICT', message: 'Agent profile changed; refresh and retry' },
      cacheControl: null,
      setCookie: null,
      status: 409,
    })
    expect(calls.some((call) => call.name === 'changeAgentProfile')).toBe(false)
  })

  test('POST refuses malformed changes and oversize bodies', async () => {
    const cases: Array<{ body: string; headers?: Record<string, string> }> = [
      { body: '{nope' },
      { body: JSON.stringify({ ...DEVICE_PIN }) },
      { body: JSON.stringify({ ...DEVICE_PIN, expectedRevision: 3, extra: 1 }) },
      { body: JSON.stringify({ ...DEVICE_PIN, expectedRevision: 3, pad: 'x'.repeat(4200) }) },
      { body: '{}', headers: { 'content-length': '5000' } },
    ]
    for (const { body, headers } of cases) {
      const response = await profileRoute.POST!({
        request: send('POST', profilePath, { body, headers }),
        params: agentParams,
      })
      expect(await snapshot(response)).toMatchObject({ body: invalid, status: 400 })
    }
  })

  test('POST answers the control-plane refusal for a foreign pin', async () => {
    const response = await profileRoute.POST!({
      request: send('POST', profilePath, { body: { ...FOREIGN_PIN, expectedRevision: 3 } }),
      params: agentParams,
    })
    expect(await snapshot(response)).toMatchObject({
      body: { code: 'CONTROL_PLANE_UNAVAILABLE', message: 'Control Plane is unavailable' },
      status: 503,
    })
  })

  test('POST answers 401, 403 and 404 for the principal, update and read checks', async () => {
    const anonymous = await profileRoute.POST!({
      request: send('POST', profilePath, { body: {}, principal: 'none' }),
      params: agentParams,
    })
    expect(await snapshot(anonymous)).toMatchObject({ body: unavailable, status: 401 })
    const readDenied = await profileRoute.POST!({
      request: send('POST', profilePath, { body: {}, deny: ['workspace.read'] }),
      params: agentParams,
    })
    expect(await snapshot(readDenied)).toMatchObject({ body: unavailable, status: 404 })
    const updateDenied = await profileRoute.POST!({
      request: send('POST', profilePath, {
        body: { ...DEVICE_PIN, expectedRevision: 3 },
        deny: ['workspace.update'],
      }),
      params: agentParams,
    })
    expect(await snapshot(updateDenied)).toMatchObject({ body: unavailable, status: 403 })
    const missing = await profileRoute.POST!({
      request: send('POST', profilePath, {
        body: { ...DEVICE_PIN, expectedRevision: 3 },
        fail: { agentMissing: true },
      }),
      params: agentParams,
    })
    expect(await snapshot(missing)).toMatchObject({ body: unavailable, status: 404 })
  })
})

describe('agent lead', () => {
  const leadPath = `/api/v1/workspaces/${WORKSPACE_ID}/agents/lead`

  test('GET reads the lead with no-store', async () => {
    const response = await leadRoute.GET!({ request: send('GET', leadPath), params })
    expect(await snapshot(response)).toEqual({
      body: { lead: { agentId: AGENT_ID } },
      cacheControl: 'private, no-store',
      setCookie: null,
      status: 200,
    })
    expect(calls.some((call) => call.name === 'ensureWorkspaceLead')).toBe(false)
  })

  test('POST provisions the lead for an empty object body', async () => {
    const response = await leadRoute.POST!({
      request: send('POST', leadPath, { body: {} }),
      params,
    })
    expect(await snapshot(response)).toMatchObject({
      body: { lead: { agentId: AGENT_ID } },
      status: 200,
    })
    expect(calls.some((call) => call.name === 'ensureWorkspaceLead')).toBe(true)
  })

  test('POST refuses a non-empty, non-object, malformed or oversize body', async () => {
    const cases: Array<{ body: string; headers?: Record<string, string> }> = [
      { body: '{"a":1}' },
      { body: '[]' },
      { body: 'null' },
      { body: '{nope' },
      { body: '{}', headers: { 'content-length': '600' } },
      { body: JSON.stringify({ pad: 'x'.repeat(520) }) },
    ]
    for (const { body, headers } of cases) {
      const response = await leadRoute.POST!({
        request: send('POST', leadPath, { body, headers }),
        params,
      })
      expect(await snapshot(response)).toMatchObject({ body: invalid, status: 400 })
    }
  })

  test('GET and POST answer 404 on failure, 404 without permission and 401 without principal', async () => {
    const failed = await leadRoute.GET!({
      request: send('GET', leadPath, { fail: { lead: new Error('db down') } }),
      params,
    })
    expect(await snapshot(failed)).toMatchObject({ body: unavailable, status: 404 })
    const readDenied = await leadRoute.GET!({
      request: send('GET', leadPath, { deny: ['workspace.read'] }),
      params,
    })
    expect(await snapshot(readDenied)).toMatchObject({ body: unavailable, status: 404 })
    const writeDenied = await leadRoute.POST!({
      request: send('POST', leadPath, { body: {}, deny: ['workspace.update'] }),
      params,
    })
    expect(await snapshot(writeDenied)).toMatchObject({ body: unavailable, status: 404 })
    const anonymous = await leadRoute.GET!({
      request: send('GET', leadPath, { principal: 'none' }),
      params,
    })
    expect(await snapshot(anonymous)).toMatchObject({ body: unavailable, status: 401 })
  })
})

describe('group agent candidates', () => {
  const candidatesPath = `/api/v1/workspaces/${WORKSPACE_ID}/group-agent-candidates`
  const SOURCE = '00000000-0000-4000-8000-0000000000dd'

  test('GET lists candidates from the named source workspaces', async () => {
    const response = await candidatesRoute.GET!({
      request: send('GET', `${candidatesPath}?sourceWorkspaceId=${SOURCE}`),
      params,
    })
    expect(await snapshot(response)).toEqual({
      body: { candidates: [], grantsEnlistment: false, status: 'available' },
      cacheControl: null,
      setCookie: null,
      status: 200,
    })
    expect(
      calls.find((call) => call.name === 'listAuthorizedGroupAgentCandidates')?.args[1]
    ).toEqual({ principal: PRINCIPAL, sourceWorkspaceIds: [SOURCE], workspaceId: WORKSPACE_ID })
  })

  test('GET refuses a missing, foreign or oversize source list', async () => {
    const none = await candidatesRoute.GET!({ request: send('GET', candidatesPath), params })
    expect(await snapshot(none)).toMatchObject({ body: invalid, status: 400 })
    const extra = await candidatesRoute.GET!({
      request: send('GET', `${candidatesPath}?sourceWorkspaceId=${SOURCE}&other=1`),
      params,
    })
    expect(await snapshot(extra)).toMatchObject({ body: invalid, status: 400 })
  })

  test('GET answers unavailable with no candidates when the read fails', async () => {
    const response = await candidatesRoute.GET!({
      request: send('GET', `${candidatesPath}?sourceWorkspaceId=${SOURCE}`, {
        fail: { candidates: new Error('db down') },
      }),
      params,
    })
    expect(await snapshot(response)).toMatchObject({
      body: { candidates: [], grantsEnlistment: false, status: 'unavailable' },
      status: 200,
    })
  })

  test('GET answers 404 without read permission and 401 without a principal', async () => {
    const denied = await candidatesRoute.GET!({
      request: send('GET', `${candidatesPath}?sourceWorkspaceId=${SOURCE}`, {
        deny: ['workspace.read'],
      }),
      params,
    })
    expect(await snapshot(denied)).toMatchObject({ body: unavailable, status: 404 })
    const anonymous = await candidatesRoute.GET!({
      request: send('GET', `${candidatesPath}?sourceWorkspaceId=${SOURCE}`, { principal: 'none' }),
      params,
    })
    expect(await snapshot(anonymous)).toMatchObject({ body: unavailable, status: 401 })
  })
})
