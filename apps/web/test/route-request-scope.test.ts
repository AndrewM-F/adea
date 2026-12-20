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
          !/\b(withRequestScope|openRequestScope|runRequest|runWriteRequest|runPromiseRequest|runRequestStep)\(/.test(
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
  'api/auth/$.ts',
  'api/auth/desktop/authorize.ts',
  'api/auth/desktop/exchange.ts',
  'api/auth/desktop/logout.ts',
  'api/auth/desktop/refresh.ts',
  'api/auth/desktop/revoke.ts',
  'api/v1/portable-imports.ts',
  'api/v1/workspaces/$workspaceId/agents.ts',
  'api/v1/workspaces/$workspaceId/agents/$agentId.ts',
  'api/v1/workspaces/$workspaceId/agents/$agentId/enable.ts',
  'api/v1/workspaces/$workspaceId/agents/$agentId/presentation.ts',
  'api/v1/workspaces/$workspaceId/agents/$agentId/profile.ts',
  'api/v1/workspaces/$workspaceId/agents/$agentId/project.ts',
  'api/v1/workspaces/$workspaceId/agents/lead.ts',
  'api/v1/workspaces/$workspaceId/artifact-grants.ts',
  'api/v1/workspaces/$workspaceId/artifact-grants/$grantId/regrant.ts',
  'api/v1/workspaces/$workspaceId/artifact-grants/$grantId/revoke.ts',
  'api/v1/workspaces/$workspaceId/artifact-references.ts',
  'api/v1/workspaces/$workspaceId/artifacts.ts',
  'api/v1/workspaces/$workspaceId/channels.ts',
  'api/v1/workspaces/$workspaceId/channels/$channelId.ts',
  'api/v1/workspaces/$workspaceId/channels/$channelId/messages.ts',
  'api/v1/workspaces/$workspaceId/channels/$channelId/participants.ts',
  'api/v1/workspaces/$workspaceId/channels/$channelId/revocations.ts',
  'api/v1/workspaces/$workspaceId/channels/$channelId/shares.ts',
  'api/v1/workspaces/$workspaceId/channels/$channelId/standing.ts',
  'api/v1/workspaces/$workspaceId/content-refs.ts',
  'api/v1/workspaces/$workspaceId/content-refs/$contentId.ts',
  'api/v1/workspaces/$workspaceId/group-agent-candidates.ts',
  'api/v1/workspaces/$workspaceId/invitations.ts',
  'api/v1/workspaces/$workspaceId/invitations/$invitationId/revoke.ts',
  'api/v1/workspaces/$workspaceId/members.ts',
  'api/v1/workspaces/$workspaceId/messages/$messageId.ts',
  'api/v1/workspaces/$workspaceId/portable-export.ts',
  'api/v1/workspaces/$workspaceId/projects.ts',
  'api/v1/workspaces/$workspaceId/projects/$projectId.ts',
  'api/v1/workspaces/$workspaceId/projects/$projectId/delete.ts',
  'api/v1/workspaces/$workspaceId/projects/$projectId/members.ts',
  'api/v1/workspaces/$workspaceId/projects/$projectId/members/$userId.ts',
  'api/v1/workspaces/$workspaceId/projects/$projectId/visibility.ts',
  'api/v1/workspaces/$workspaceId/projects/reorder.ts',
  'api/v1/workspaces/$workspaceId/read-state.ts',
  'api/v1/workspaces/$workspaceId/read-state/channels/$channelId.ts',
  'api/v1/workspaces/$workspaceId/read-state/threads/$threadRootMessageId.ts',
  'api/v1/workspaces/$workspaceId/retention/status.ts',
  'api/v1/workspaces/$workspaceId/search.ts',
  'api/v1/workspaces/$workspaceId/tasks.ts',
]

// A route file keeps its runner; the Effect program may live in a server module it imports
// (`*-route-programs`, `workspace-lifecycle-programs`). The pins below read both.
function routeAndPrograms(path: string): string {
  const source = readFileSync(path, 'utf8')
  const programs = [
    ...source.matchAll(/from '([^']*(?:-route-programs|workspace-lifecycle-programs))'/g),
  ].map((match) => readFileSync(join(path, '..', `${match[1]}.ts`), 'utf8'))
  return [source, ...programs].join('\n')
}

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
  'api/v1/workspaces/$workspaceId/agents/$agentId/enable.ts',
  'api/v1/workspaces/$workspaceId/agents/$agentId/presentation.ts',
  'api/v1/workspaces/$workspaceId/agents/$agentId/profile.ts',
  'api/v1/workspaces/$workspaceId/agents/$agentId/project.ts',
  'api/v1/workspaces/$workspaceId/projects/$projectId.ts',
  'api/v1/workspaces/$workspaceId/projects/$projectId/members.ts',
  'api/v1/workspaces/$workspaceId/runtime-nodes/index.ts',
  'api/v1/workspaces/$workspaceId/runtime-nodes/pair.ts',
  'api/v1/workspaces/$workspaceId/runtime-nodes/$runtimeNodeId/challenges.ts',
  'api/v1/workspaces/$workspaceId/runtime-nodes/$runtimeNodeId/connections.ts',
  'api/v1/workspaces/$workspaceId/runtime-nodes/$runtimeNodeId/forget.ts',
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
      const source = routeAndPrograms(join(routes, file))
      expect({ file, provided: source.includes('provideRequestDatabase(') }).toEqual({
        file,
        provided: true,
      })
    }
  })

  test('projects POST admits the workspace before it resolves Control Plane scope', () => {
    const source = routeAndPrograms(join(routes, 'api/v1/workspaces/$workspaceId/projects.ts'))
    const admitted = source.indexOf("yield* admitWorkspaceRoute(request, 'workspace.update'")
    const created = source.indexOf('}).projectCreate(')
    const scoped = source.indexOf(
      'controlPlaneScopeResolver(workspaceId, projectId, backgroundDatabase.client)'
    )
    expect(admitted).toBeGreaterThan(-1)
    expect(created).toBeGreaterThan(admitted)
    expect(scoped).toBeGreaterThan(created)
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

// Workspace lifecycle and detail routes moved onto RequestDatabase in card 14g (adea#285, C2). The
// workspace delete route's POST still hands `applicationDatabase` to its Promise handler, so it is
// listed only for its GET program's provider check.
const workspaceRequestDatabaseRoutes = [
  'api/workspaces.ts',
  'api/workspaces/$workspaceId.ts',
  'api/workspaces/bootstrap.ts',
  'api/workspaces/reorder.ts',
  'api/workspaces/claim.ts',
  'api/workspaces/$workspaceId/delete.ts',
  'api/workspace-invitations/accept.ts',
]

describe('workspace routes moved onto RequestDatabase (card 14g)', () => {
  test('no longer call applicationDatabase() in their Effect programs', () => {
    const direct = workspaceRequestDatabaseRoutes
      .map((file) => join(routes, file))
      .filter((path) => readFileSync(path, 'utf8').includes('applicationDatabase()'))
      .map((path) => relative(routes, path))
    expect(direct).toEqual([])
    // The addressed-turn helpers moved with them: their programs read the request database.
    const addressed = readFileSync(
      join(import.meta.dir, '../src/server/addressed-turn-routes.ts'),
      'utf8'
    )
    expect(addressed).not.toContain('applicationDatabase(')
  })

  test('provide the request database to the program they run', () => {
    for (const file of workspaceRequestDatabaseRoutes) {
      const source = routeAndPrograms(join(routes, file))
      expect({ file, provided: source.includes('provideRequestDatabase(') }).toEqual({
        file,
        provided: true,
      })
    }
  })
})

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

// Card 14g (C3): these route files answer through runRequest or runWriteRequest only. Their handlers
// are `handleTaskAction`, `cancelTurnRequest`, `addressTurnRequest`, `listTurnsRequest` and
// `restoreProjectRequest`, each of which opens its own request scope, so the Promise
// `withRequestScope` wrapper was a second scope with nothing to close. Pinned so it stays removed.
const MOVED_TO_BOUNDARY_ROUTE_FILES = [
  'api/v1/workspaces/$workspaceId/tasks/$taskId.ts',
  'api/v1/workspaces/$workspaceId/tasks/$taskId/archive.ts',
  'api/v1/workspaces/$workspaceId/tasks/$taskId/artifacts.ts',
  'api/v1/workspaces/$workspaceId/tasks/$taskId/assign.ts',
  'api/v1/workspaces/$workspaceId/tasks/$taskId/cancel.ts',
  'api/v1/workspaces/$workspaceId/tasks/$taskId/complete.ts',
  'api/v1/workspaces/$workspaceId/tasks/$taskId/conversation.ts',
  'api/v1/workspaces/$workspaceId/tasks/$taskId/dependencies.ts',
  'api/v1/workspaces/$workspaceId/tasks/$taskId/project.ts',
  'api/v1/workspaces/$workspaceId/tasks/$taskId/queue.ts',
  'api/v1/workspaces/$workspaceId/tasks/$taskId/review.ts',
  'api/v1/workspaces/$workspaceId/tasks/$taskId/start.ts',
  'api/v1/workspaces/$workspaceId/projects/$projectId/restore.ts',
  'api/v1/workspaces/$workspaceId/channels/$channelId/turns.ts',
  'api/v1/workspaces/$workspaceId/channels/$channelId/turns/$turnId/cancel.ts',
]

describe('routes moved from withRequestScope onto the Effect boundary (card 14g)', () => {
  test.each(MOVED_TO_BOUNDARY_ROUTE_FILES)('%s does not wrap in withRequestScope', (file) => {
    expect(readFileSync(join(routes, file), 'utf8')).not.toContain('withRequestScope')
  })
})

// The remaining route files that reached the application database through a Promise option answer
// through RequestDatabase (adea#285). A moved file must name RequestDatabase and not applicationDatabase.
describe('remaining route files on RequestDatabase', () => {
  const src = join(import.meta.dir, '../src')
  // Each route names its handler module when the database read lives there.
  const routeFiles: Array<[string, string | undefined]> = [
    ['api/workspaces/archived.ts', 'server/workspace-archived-handler.ts'],
    ['api/workspaces/$workspaceId/delete.ts', 'server/workspace-deletion-handler.ts'],
    ['api/workspace-invitations/preview.ts', 'server/workspace-invitation-preview-handler.ts'],
    ['api/v1/workspaces/$workspaceId/projects.ts', undefined],
    ['api/auth/$.ts', undefined],
  ]
  test.each(routeFiles)('%s reaches the database only through RequestDatabase', (file, handler) => {
    expect(readFileSync(join(routes, file), 'utf8')).not.toContain('applicationDatabase')
    const owner = handler ? join(src, handler) : join(routes, file)
    expect(routeAndPrograms(owner)).toContain('RequestDatabase')
  })
})

// The Worker entry opens its request scopes through the Effect boundary (adea#284 C3): the document
// gate through the step helper, the Pi relay connect path through runWriteRequest over
// RequestDatabase, so its trust read uses the request's client and no Promise scope wraps it.
describe('worker entry scope', () => {
  test('the document gate runs through runEffectRequestStep and the relay connect through the boundary', () => {
    const source = readFileSync(join(import.meta.dir, '../src/start/worker.ts'), 'utf8')
    expect(source).toContain('runEffectRequestStep(')
    expect(source).toContain('runWriteRequest(')
    expect(source).toContain('requestDatabaseOpener')
    expect(source).not.toContain('applicationDatabase')
    expect(source).not.toContain('withRequestScope')
  })

  test('the Sim authority entrypoint opens its scope through runRequestStep', () => {
    const source = readFileSync(
      join(import.meta.dir, '../src/start/sim-authority-entrypoint.ts'),
      'utf8'
    )
    expect(source).toContain('runRequestStep(')
    expect(source).not.toContain('withRequestScope')
  })
})

// After card 14all no server or route source names the Promise request scope wrapper outside its own
// module: every answering path opens its scope through the Effect boundary (runRequest,
// runWriteRequest, runPromiseRequest, runRequestStep) or `openRequestScope`.
describe('withRequestScope stays inside request-scope.ts', () => {
  const src = join(import.meta.dir, '../src')
  const allSources = (directory: string): string[] =>
    readdirSync(directory).flatMap((name) => {
      const path = join(directory, name)
      if (statSync(path).isDirectory()) return allSources(path)
      return /\.(ts|tsx)$/.test(name) ? [path] : []
    })
  test('no other source names it', () => {
    const named = allSources(src)
      .filter((path) => readFileSync(path, 'utf8').includes('withRequestScope'))
      .map((path) => relative(src, path))
    expect(named).toEqual(['server/request-scope.ts'])
  })

  const FORMERLY_SCOPED_FAMILY_FILES = [
    'api/v1/workspaces/$workspaceId/channels/$channelId/lead-turn.ts',
    'api/v1/workspaces/$workspaceId/channels/$channelId/lead-turns.ts',
    'api/v1/workspaces/$workspaceId/lead-turns/$intentId.ts',
    'api/v1/workspaces/$workspaceId/lead-turns/$intentId/relay-intent.ts',
    'api/v1/workspaces/$workspaceId/lead-turns/$intentId/relay/$step.ts',
    'api/v1/workspaces/$workspaceId/relay/content-keys/$recipientKeyId.ts',
    'api/v1/workspaces/$workspaceId/relay/content-keys/index.ts',
    'api/v1/workspaces/$workspaceId/relay/keyring.ts',
    'api/v1/workspaces/$workspaceId/relay/presence.ts',
    'api/v1/workspaces/$workspaceId/relay/queued/$commandId.ts',
    'api/v1/workspaces/$workspaceId/relay/session-approvals/$requestId.ts',
    'api/v1/workspaces/$workspaceId/relay/session-approvals/index.ts',
    'api/v1/workspaces/$workspaceId/sync/$action.ts',
    'api/marketplace/catalog.ts',
    'api/marketplace/install.ts',
    'api/marketplace/installations/get.ts',
    'api/marketplace/installations/list.ts',
    'api/marketplace/installations/uninstall.ts',
  ]
  test.each(FORMERLY_SCOPED_FAMILY_FILES)('%s answers through the boundary only', (file) => {
    const source = readFileSync(join(routes, file), 'utf8')
    expect(source).not.toContain('withRequestScope')
    expect(source).not.toContain('openRequestScope')
  })
})

// Lead-turn reads, the pi device relay, device sync, addressed turns, the Sim launch and the SSE
// event stream (adea#286). None of them may name `applicationDatabase(`: each reads the request's
// client through RequestDatabase, provided by provideRequestDatabase or by the request-scoped
// `requestDatabaseClient`.
const requestDatabaseFamilies = [
  '../src/server/lead-turn-routes.ts',
  '../src/server/pi-device-relay-routes.ts',
  '../src/server/device-sync-routes.ts',
  '../src/server/addressed-turn-routes.ts',
  '../src/server/sim-api.ts',
  '../src/start/sim-authority-entrypoint.ts',
  '../src/start/routes/api/v1/workspaces/$workspaceId/events.ts',
]

describe('lead turn, relay, device sync, addressed turn, sim and event stream on RequestDatabase', () => {
  test.each(requestDatabaseFamilies)('%s does not call applicationDatabase()', (file) => {
    const source = readFileSync(join(import.meta.dir, file), 'utf8')
    expect(source).not.toContain('applicationDatabase(')
  })

  test.each(requestDatabaseFamilies)('%s reads RequestDatabase or provides it', (file) => {
    const source = readFileSync(join(import.meta.dir, file), 'utf8')
    expect(/RequestDatabase|requestDatabaseClient|provideRequestDatabase/.test(source)).toBe(true)
  })

  test('the marketplace routes never open the application database', () => {
    const marketplace = join(routes, 'api/marketplace')
    for (const path of files(marketplace)) {
      expect({ path, direct: readFileSync(path, 'utf8').includes('applicationDatabase(') }).toEqual(
        {
          path,
          direct: false,
        }
      )
    }
  })
})

// The process environment is read in one place per request (adea#284 C1, #285 C4): runtimeEnvironment()
// in effect/runtime-config.ts. Everything else takes it as a dependency or asks that reader at the edge.
// worker-bindings.ts writes resolved secrets back onto it, which is hydration, not a read.
describe('the process environment is read through RuntimeConfig', () => {
  test('only runtime-config.ts and the Worker binding hydration name process.env', () => {
    const src = join(import.meta.dir, '../src')
    const named = files(src)
      .filter((path) => /\.tsx?$/.test(path))
      .filter((path) => readFileSync(path, 'utf8').includes('process.env'))
      .map((path) => path.slice(src.length + 1))
      .toSorted()
    expect(named).toEqual(['server/effect/runtime-config.ts', 'server/worker-bindings.ts'])
  })

  test('the authorization, desktop auth and principal edge modules name neither', () => {
    for (const file of [
      'workspace-authorization.ts',
      'desktop-auth.ts',
      'workspace-principal-edge.ts',
    ]) {
      const source = readFileSync(join(import.meta.dir, '../src/server', file), 'utf8')
      expect({ file, database: source.includes('applicationDatabase') }).toEqual({
        file,
        database: false,
      })
      expect({ file, env: source.includes('process.env') }).toEqual({ file, env: false })
    }
  })
})

// Every caller reaches the request's client through RequestDatabase or an explicit dependency
// (adea#285 C2). `applicationDatabase()` is called only by `provideRequestDatabase`, in database.ts.
describe('applicationDatabase() has one caller', () => {
  test('only database.ts calls it', () => {
    const src = join(import.meta.dir, '../src')
    const callers = files(src)
      .filter((path) => /\.tsx?$/.test(path))
      .filter((path) => readFileSync(path, 'utf8').includes('applicationDatabase('))
      .map((path) => path.slice(src.length + 1))
      .toSorted()
    expect(callers).toEqual(['server/database.ts'])
  })
})
