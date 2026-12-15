// The account-wide directory and inbox routes delegate to injected handlers
// instead of authorizing a workspace: there is no workspace id in their URL
// space, and a per-workspace check would be a second, weaker source of truth
// next to the query's own membership/project/participation predicates. This
// boundary pins that wiring per route file: the route runs one Effect program
// on the request boundary, the program's guard runs first, the principal gate
// answers 401, and exactly one account*Response call receives the application
// database and the matching @adea-ai/db query.
//
// The programs live in apps/web/src/server/effect/account.ts (adea#284 rule 3:
// one runRequest per request, the route only names its program and mapping).
//
// The route modules import `@tanstack/solid-router`, whose module scope needs
// the bundler's solid-js/web client aliasing, so bun cannot initialize them
// even under react-server conditions — these textual pins stay for exactly
// that part. The behavior of every status and body is pinned by
// apps/web/test/isolated/account-effect.test.ts (run by apps/web/test/account-effect.test.ts),
// and the real guard, 401 gate and 404/503 mappings are exercised with a real
// database by apps/web/test/integration (run by scripts/ci/test-integration.ts).

import { describe, expect, test } from 'bun:test'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../..', import.meta.url))
const PROGRAM_FILE = 'apps/web/src/server/effect/account.ts'

const ROUTES = [
  {
    file: 'apps/web/src/start/routes/api/v1/account/agents.ts',
    path: '/api/v1/account/agents',
    program: 'accountAgentsProgram',
    handler: 'accountAgentDirectoryResponse',
    query: 'accountAgentDirectory',
  },
  {
    file: 'apps/web/src/start/routes/api/v1/account/agents/$agentId.ts',
    path: '/api/v1/account/agents/$agentId',
    program: 'accountAgentLookupProgram',
    handler: 'accountAgentLookupResponse',
    query: 'findAccountAgent',
  },
  {
    file: 'apps/web/src/start/routes/api/v1/account/conversations.ts',
    path: '/api/v1/account/conversations',
    program: 'accountConversationsProgram',
    handler: 'accountConversationInboxResponse',
    query: 'accountConversationInbox',
  },
  {
    file: 'apps/web/src/start/routes/api/v1/account/conversations/$conversationId.ts',
    path: '/api/v1/account/conversations/$conversationId',
    program: 'accountConversationProgram',
    handler: 'accountConversationLookupResponse',
    query: 'findAccountConversation',
  },
] as const

/** The source of one exported program: from its declaration to the next export. */
function programBody(source: string, name: string): string {
  const start = source.indexOf(`export function ${name}(`)
  if (start < 0) return ''
  const next = source.indexOf('\nexport ', start + 1)
  return source.slice(start, next < 0 ? undefined : next)
}

describe('account directory route boundary', () => {
  for (const route of ROUTES)
    test(`${route.path} wires its program, mapping and one handler call`, async () => {
      const source = await readFile(join(root, route.file), 'utf8')
      const program = await readFile(join(root, PROGRAM_FILE), 'utf8')
      const body = programBody(program, route.program)
      expect(body).not.toBe('')

      // The registered path is the account-scoped one; no workspace segment.
      expect(source).toContain(`createFileRoute('${route.path}')`)
      expect(source).not.toContain('$workspaceId')
      // The route runs its program on the request boundary, and the early answers map through
      // accountRouteMapping.
      expect(source).toContain('runRequest(')
      expect(source).toContain(`${route.program}(`)
      expect(source).toContain('accountRouteMapping')
      // The desktop trust list comes from the RuntimeConfig port in the program, not from process.env here.
      expect(source).not.toContain('process.env')
      expect(program).toContain('yield* RuntimeConfig')
      expect(program).toContain('desktopTrustedOrigins(config.environment)')
      expect(source).toContain('handleDesktopWorkspacePreflight(request)')
      // No per-workspace authorization: the queries carry their own.
      expect(source).not.toContain('authorizeWorkspace')
      expect(program).not.toContain('authorizeWorkspace')

      // Guard first, then the principal gate, then one handler call.
      const guardAt = body.indexOf('guard(request)')
      const principalAt = body.indexOf('principal(request)')
      const handlerAt = body.indexOf(`${route.handler}(`)
      expect(guardAt).toBeGreaterThanOrEqual(0)
      expect(principalAt).toBeGreaterThan(guardAt)
      expect(handlerAt).toBeGreaterThan(principalAt)
      expect(program.match(new RegExp(`${route.handler}\\(`, 'gu'))).toHaveLength(1)
      expect(program).toContain('rejectUntrustedDesktopWorkspaceRequest(')
      // The principal comes from the RequestAuthority port; a missing principal is the catalogue's 401.
      expect(program).toContain('requestPrincipalEffect(authority, request, { database })')
      expect(program).toContain('new WorkspaceRouteUnauthenticated()')

      // The program gets the request's database as RequestDatabase, and the handler receives it.
      expect(body).toContain('provideRequestDatabase(')
      expect(body).toContain('database.use(')
      expect(body).not.toContain('applicationDatabase()')
      expect(program).toContain(`'@adea-ai/db'`)
      expect(program).toContain(route.query)
    })
})
