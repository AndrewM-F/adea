import { describe, expect, test } from 'bun:test'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'

// `applicationDatabase()` opens one client per request and registers its close with the current
// request scope. Outside a scope nothing closes it, so the client leaks until the driver's idle
// timeout. API routes are not scoped by the Worker entry, so each route that opens the database
// must scope itself (withRequestScope / openRequestScope, or runRequest, which joins or opens one).
const routes = join(import.meta.dir, '../src/start/routes')

function files(directory: string): string[] {
  return readdirSync(directory).flatMap((name) => {
    const path = join(directory, name)
    return statSync(path).isDirectory() ? files(path) : path.endsWith('.ts') ? [path] : []
  })
}

describe('API routes that open the application database', () => {
  test('run inside a request scope', () => {
    const unscoped = files(routes)
      .filter((path) => readFileSync(path, 'utf8').includes('applicationDatabase()'))
      .filter(
        (path) =>
          !/\b(withRequestScope|openRequestScope|runRequest|runWriteRequest)\(/.test(
            readFileSync(path, 'utf8')
          )
      )
      .map((path) => relative(routes, path))
    expect(unscoped).toEqual([])
  })
})

// The workspace route files that answer through the Effect boundary own their scope: each handler is
// a runRequest or runWriteRequest program, which opens its own request scope when none is open. A
// route file that wraps its handler in withRequestScope again is a regression, so these files are
// pinned to never name it.
const BOUNDARY_ROUTE_FILES = [
  'api/workspaces.ts',
  'api/workspaces/$workspaceId.ts',
  'api/workspaces/$workspaceId/archive.ts',
  'api/workspaces/$workspaceId/delete.ts',
  'api/workspaces/$workspaceId/reopen.ts',
  'api/workspaces/archived.ts',
  'api/workspaces/bootstrap.ts',
  'api/workspaces/claim.ts',
  'api/workspaces/reorder.ts',
  'api/workspace-invitations/accept.ts',
  'api/workspace-invitations/preview.ts',
]

describe('workspace route files answer through the Effect boundary', () => {
  test.each(BOUNDARY_ROUTE_FILES)('%s does not wrap its handlers in withRequestScope', (file) => {
    expect(readFileSync(join(routes, file), 'utf8')).not.toContain('withRequestScope')
  })

  test('the v1 runtime-node route files do not wrap their handlers in withRequestScope', () => {
    const wrapped = files(join(routes, 'api/v1/workspaces/$workspaceId/runtime-nodes'))
      .filter((path) => readFileSync(path, 'utf8').includes('withRequestScope'))
      .map((path) => relative(routes, path))
    expect(wrapped).toEqual([])
  })
})

// The v1 channels family and the account directory programs read the request's database through
// RequestDatabase (adea#285). A moved file must not reach applicationDatabase() again.
describe('channel and account routes on RequestDatabase', () => {
  const src = join(import.meta.dir, '../src')
  const moved = [
    'server/channel-message-post.ts',
    'server/effect/account.ts',
    'start/routes/api/v1/workspaces/$workspaceId/channels.ts',
    'start/routes/api/v1/workspaces/$workspaceId/channels/$channelId.ts',
    'start/routes/api/v1/workspaces/$workspaceId/channels/$channelId/messages.ts',
    'start/routes/api/v1/workspaces/$workspaceId/channels/$channelId/participants.ts',
    'start/routes/api/v1/workspaces/$workspaceId/channels/$channelId/revocations.ts',
    'start/routes/api/v1/workspaces/$workspaceId/channels/$channelId/shares.ts',
    'start/routes/api/v1/workspaces/$workspaceId/channels/$channelId/standing.ts',
  ]

  test('the moved files no longer call applicationDatabase()', () => {
    const direct = moved.filter((file) =>
      readFileSync(join(src, file), 'utf8').includes('applicationDatabase(')
    )
    expect(direct).toEqual([])
  })
})

// Routes moved onto RequestDatabase (adea#285): the Effect program takes the request's database as
// RequestDatabase, provided by provideRequestDatabase next to its runRequest or runWriteRequest.
const moved = [
  'api/v1/workspaces/$workspaceId/agents.ts',
  'api/v1/workspaces/$workspaceId/agents/lead.ts',
  'api/v1/workspaces/$workspaceId/agents/$agentId.ts',
  'api/v1/workspaces/$workspaceId/agents/$agentId/presentation.ts',
  'api/v1/workspaces/$workspaceId/agents/$agentId/profile.ts',
  'api/v1/workspaces/$workspaceId/agents/$agentId/project.ts',
  'api/v1/workspaces/$workspaceId/projects/$projectId.ts',
  'api/v1/workspaces/$workspaceId/projects/$projectId/members.ts',
  'api/v1/workspaces/$workspaceId/runtime-nodes/index.ts',
  'api/v1/workspaces/$workspaceId/runtime-nodes/pair.ts',
  'api/v1/workspaces/$workspaceId/runtime-nodes/$runtimeNodeId/challenges.ts',
  'api/v1/workspaces/$workspaceId/runtime-nodes/$runtimeNodeId/connections.ts',
  'api/v1/workspaces/$workspaceId/runtime-nodes/$runtimeNodeId/proof.ts',
  'api/v1/workspaces/$workspaceId/runtime-nodes/$runtimeNodeId/rename.ts',
  'api/v1/workspaces/$workspaceId/runtime-nodes/$runtimeNodeId/revoke.ts',
  'api/v1/workspaces/$workspaceId/runtime-nodes/$runtimeNodeId/rotate.ts',
]

describe('routes moved onto RequestDatabase', () => {
  test('no longer call applicationDatabase() directly', () => {
    for (const file of moved) {
      const source = readFileSync(join(routes, file), 'utf8')
      expect({ file, direct: source.includes('applicationDatabase(') }).toEqual({
        file,
        direct: false,
      })
    }
  })

  test('provide the request database to the program they run', () => {
    for (const file of moved) {
      const source = readFileSync(join(routes, file), 'utf8')
      expect({ file, provided: source.includes('provideRequestDatabase(') }).toEqual({
        file,
        provided: true,
      })
    }
  })

  test('projects POST admits the workspace before it resolves Control Plane scope', () => {
    const source = readFileSync(join(routes, 'api/v1/workspaces/$workspaceId/projects.ts'), 'utf8')
    const admitted = source.indexOf('admitWorkspaceRoute(request')
    const scoped = source.indexOf('controlPlaneScopeResolver(workspaceId, projectId)')
    expect(admitted).toBeGreaterThan(-1)
    expect(scoped).toBeGreaterThan(admitted)
  })
})

// Routes and helpers moved onto RequestDatabase (adea#285, slices 9 and 10). Each reaches the
// request's client through the Effect service, so none may call `applicationDatabase()` again.
const requestDatabaseRoutes = [
  'api/v1/portable-imports.ts',
  'api/v1/workspaces/$workspaceId/artifacts.ts',
  'api/v1/workspaces/$workspaceId/artifact-references.ts',
  'api/v1/workspaces/$workspaceId/artifact-grants.ts',
  'api/v1/workspaces/$workspaceId/artifact-grants/$grantId/regrant.ts',
  'api/v1/workspaces/$workspaceId/artifact-grants/$grantId/revoke.ts',
  'api/v1/workspaces/$workspaceId/content-refs.ts',
  'api/v1/workspaces/$workspaceId/content-refs/$contentId.ts',
  'api/v1/workspaces/$workspaceId/search.ts',
  'api/v1/workspaces/$workspaceId/portable-export.ts',
  'api/v1/workspaces/$workspaceId/tasks.ts',
  'api/v1/workspaces/$workspaceId/tasks/$taskId.ts',
  'api/v1/workspaces/$workspaceId/members.ts',
  'api/v1/workspaces/$workspaceId/invitations.ts',
  'api/v1/workspaces/$workspaceId/invitations/$invitationId/revoke.ts',
  'api/v1/workspaces/$workspaceId/messages/$messageId.ts',
  'api/v1/workspaces/$workspaceId/read-state.ts',
  'api/v1/workspaces/$workspaceId/read-state/channels/$channelId.ts',
  'api/v1/workspaces/$workspaceId/read-state/threads/$threadRootMessageId.ts',
  'api/v1/workspaces/$workspaceId/group-agent-candidates.ts',
]

describe('API routes moved onto RequestDatabase', () => {
  test('no longer call applicationDatabase()', () => {
    const direct = requestDatabaseRoutes
      .map((file) => join(routes, file))
      .filter((path) => readFileSync(path, 'utf8').includes('applicationDatabase('))
      .map((path) => relative(routes, path))
    expect(direct).toEqual([])
  })

  test('the task helpers no longer call applicationDatabase() either', () => {
    const helper = join(import.meta.dir, '../src/server/task-request.ts')
    expect(readFileSync(helper, 'utf8')).not.toContain('applicationDatabase(')
  })
})
