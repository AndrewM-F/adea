import { expect, mock, test } from 'bun:test'
import { generateKeyPairSync, sign } from 'node:crypto'
import { Effect, Exit, Layer } from 'effect'

const WORKSPACE = `wsp_${'0'.repeat(26)}`
const OTHER = `wsp_${'1'.repeat(26)}`
const { privateKey, publicKey } = generateKeyPairSync('ed25519')
const environment = {
  ROAM_SPENDING_ORIGIN: 'https://spend.example',
  ROAM_SPENDING_ISSUER: 'https://cp.example',
  ROAM_SPENDING_KEY_ID: 'k1',
  ROAM_SPENDING_PUBLIC_KEY: publicKey.export({ format: 'jwk' }).x!,
  ROAM_SPENDING_WORKSPACE_IDS: WORKSPACE,
  CONTROL_PLANE_SIGNING_KEY: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
  CONTROL_PLANE_SIGNING_KEY_ID: 'web-1',
  CONTROL_PLANE_SIGNING_ISSUER: 'https://adea.example',
  NODE_ENV: 'production',
}
const mapped = { workspaceId: WORKSPACE }
const { requestDatabaseLayer } = await import('../src/server/effect/database')
const databaseLayer = requestDatabaseLayer(() => ({}) as never)
mock.module('server-only', () => ({}))
mock.module('@adea-ai/db', () => ({
  controlPlaneScopeIds: async () => ({ ...mapped }),
  markWorkspaceControlPlaneUsed: async () => {},
  resolveDesktopSessionWithMembershipAndScope: async () => undefined,
}))
mock.module('../src/server/database', () => ({
  provideRequestDatabase: <A, E, R>(program: Effect.Effect<A, E, R>) =>
    Effect.provide(program, databaseLayer),
}))
const { requestAuthorityLayer } = await import('../src/server/effect/request-authority')
const { handleRoamSpendingPersonEffect } = await import('../src/server/roam-spending-person')
const { roamSpendingTicketProgram } = await import('../src/server/roam-spending-ticket')
const { decideRoamToolApprovalProgram, roamToolApprovalsProgram } =
  await import('../src/server/roam-spending-tool-approvals')
const { ROAM_SPENDING_PERSON_PATH, roamSpendingTrust } =
  await import('../src/server/roam-spending-trust')

const at = Date.parse('2026-10-01T06:00:00.000Z')
const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url')

/** What `createProductPersonCheck` in Control Plane sends. */
function question(claims: Record<string, unknown> = {}, body: Record<string, unknown> = {}) {
  const signed = `${encode({ alg: 'EdDSA', kid: 'k1', typ: 'JWT' })}.${encode({
    audience: 'adea-roam-spending',
    credentialId: 'roam-spending:1',
    credentialKind: 'service',
    expiresAt: new Date(at + 60_000).toISOString(),
    issuedAt: new Date(at).toISOString(),
    issuer: environment.ROAM_SPENDING_ISSUER,
    keyId: 'k1',
    principalId: 'svc_control-plane',
    projectIds: [],
    scopes: ['execution:read'],
    workspaceIds: [WORKSPACE],
    ...claims,
  })}`
  const signature = sign(null, Buffer.from(signed), privateKey).toString('base64url')
  return new Request(`https://adea.example${ROAM_SPENDING_PERSON_PATH}`, {
    method: 'POST',
    headers: { authorization: `Bearer ${signed}.${signature}` },
    body: JSON.stringify({
      workspaceId: WORKSPACE,
      executionId: 'exe_1',
      principalRef: 'user:one',
      ...body,
    }),
  })
}

async function answer(request: Request, options: { off?: boolean; offline?: boolean } = {}) {
  const asked: unknown[] = []
  const response = await Effect.runPromise(
    handleRoamSpendingPersonEffect(request, {
      trust: options.off ? undefined : roamSpendingTrust(environment),
      allowed: async (...input) => {
        if (options.offline) throw new Error('database offline')
        asked.push(input)
        return input[1] === 'one'
      },
      now: () => at + 1_000,
    })
  )
  return { asked, status: response.status, body: await response.text() }
}

test('answers a signed question about one person with yes or no', async () => {
  expect(await answer(question())).toEqual({
    asked: [[WORKSPACE, 'one']],
    status: 200,
    body: '{"allowed":true}',
  })
  expect((await answer(question({}, { principalRef: 'user:two' }))).body).toBe('{"allowed":false}')
})

test.each([
  ['another audience', question({ audience: 'adea-pi-relay' })],
  ['another principal', question({ principalId: 'svc_agent-hq' })],
  ['an expired credential', question({ expiresAt: new Date(at).toISOString() })],
  ['a workspace the credential does not name', question({}, { workspaceId: OTHER })],
  ['a workspace that is not listed', question({ workspaceIds: [OTHER] }, { workspaceId: OTHER })],
  ['a caller that is not a person', question({}, { principalRef: 'agent:one' })],
  ['an unknown field', question({}, { extra: true })],
])('refuses %s without reading the membership', async (_name, request) => {
  expect(await answer(request)).toEqual({ asked: [], status: 404, body: '' })
})

test('a changed question or a missing setup is refused, and a fault is not an answer', async () => {
  const forged = question()
  const token = forged.headers.get('authorization')!
  forged.headers.set('authorization', `${token.slice(0, -4)}AAAA`)
  expect((await answer(forged)).status).toBe(404)
  expect((await answer(question(), { off: true })).status).toBe(404)
  expect(await answer(question(), { offline: true })).toMatchObject({ status: 503, body: '' })
})

test.each(Object.keys(environment).filter((name) => name.startsWith('ROAM_SPENDING_')))(
  'is off without a valid %s',
  (name) => {
    expect(roamSpendingTrust(environment)).toBeDefined()
    for (const value of [undefined, '', 'http://127.0.0.1 x'])
      if (name !== 'ROAM_SPENDING_ISSUER' || !value)
        expect(roamSpendingTrust({ ...environment, [name]: value })).toBeUndefined()
  }
)

type Sent = { url: string; token: string; body: Record<string, unknown> }
const issued = {
  ticket: 't',
  expiresAt: '2026-10-01T06:05:00.000Z',
  alias: 'a',
  maximumInputTokens: 1_000,
  maximumOutputTokens: 100,
}
async function ticket(
  options: {
    environment?: Record<string, string>
    allowed?: boolean
    body?: unknown
    now?: number
    reply?: () => Response
    program?: typeof roamSpendingTicketProgram
  } = {}
) {
  const sent: Sent[] = []
  const authority = requestAuthorityLayer({
    guardDesktop: () => null,
    resolvePrincipal: async () => ({
      clearTemporaryCredential: false,
      principal: { kind: 'user', userId: 'one' },
      sessionRotated: false,
      temporary: false,
    }),
    authorize: async (_principal: unknown, permission: string) => ({
      allowed: permission === 'runtime.invoke' && options.allowed !== false,
    }),
  } as never)
  const exit = await Effect.runPromiseExit(
    (options.program ?? roamSpendingTicketProgram)(
      new Request('https://adea.example/api/v1/workspaces/w/roam-spending/ticket', {
        method: 'POST',
        ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
      }),
      '00000000-0000-4000-8000-0000000000aa',
      {
        environment: options.environment ?? environment,
        now: () => options.now ?? at,
        // Partial double: only the call itself is used, never fetch.preconnect.
        fetch: (async (url: string, init: RequestInit) => {
          const token = new Headers(init.headers).get('authorization')!.slice('Bearer '.length)
          sent.push({ url, token, body: JSON.parse(String(init.body)) })
          return options.reply?.() ?? Response.json(issued)
        }) as unknown as typeof fetch,
      }
    ).pipe(Effect.provide(Layer.mergeAll(authority, databaseLayer)))
  )
  const failure = Exit.isFailure(exit) ? JSON.stringify(exit.cause) : ''
  return { sent, failure, response: Exit.isSuccess(exit) ? exit.value : undefined }
}

test('a member gets a ticket for their own day, asked for with a scoped credential', async () => {
  const { response, sent } = await ticket()
  expect(await response?.json()).toEqual({
    ...issued,
    endpoint: 'https://spend.example/v1/model-endpoint',
  })
  expect(response?.headers.get('cache-control')).toBe('private, no-store')
  expect(sent).toHaveLength(1)
  expect(sent[0]!.url).toBe('https://spend.example/v1/model-endpoint/tickets')
  expect(sent[0]!.body).toMatchObject({
    operation: 'model-endpoint.issue-ticket',
    workspaceId: WORKSPACE,
    parameters: { chatId: 'roam-day:2026-10-01', actorUserId: 'one' },
  })
  const claims = JSON.parse(Buffer.from(sent[0]!.token.split('.')[1]!, 'base64url').toString())
  expect(claims).toMatchObject({
    scopes: ['model-endpoint:issue-ticket'],
    workspaceIds: [WORKSPACE],
  })
})

const named = async (options: Parameters<typeof ticket>[0]) =>
  (await ticket(options)).sent.map(({ body }) => body['parameters'])

test('the server names the day, so a caller cannot open a second allowance', async () => {
  const today = [{ chatId: 'roam-day:2026-10-01', actorUserId: 'one' }]
  expect(await named({ body: { chatId: 'another', actorUserId: 'two' } })).toEqual(today)
  expect(await named({ now: Date.parse('2026-10-01T23:59:59.999Z') })).toEqual(today)
  expect(await named({ now: Date.parse('2026-10-02T00:00:00.000Z') })).toEqual([
    { chatId: 'roam-day:2026-10-02', actorUserId: 'one' },
  ])
})

test('asks nobody when it is off, not allowed or not listed', async () => {
  const { ROAM_SPENDING_ORIGIN: _origin, ...off } = environment
  for (const [options, failure] of [
    [{ environment: off }, 'WorkspaceRouteUnavailable'],
    [{ allowed: false }, 'WorkspaceRouteUnavailable'],
    [
      { environment: { ...environment, ROAM_SPENDING_WORKSPACE_IDS: OTHER } },
      'workspace_spending_not_set_up',
    ],
  ] as const) {
    const result = await ticket(options)
    expect(result.failure).toContain(failure)
    expect(result.sent).toHaveLength(0)
  }
})

test('says whether spending was refused or could not be asked for', async () => {
  const refused = await ticket({ reply: () => new Response('', { status: 403 }) })
  expect(refused.failure).toContain('workspace_spending_not_approved')
  for (const reply of [
    () => new Response('', { status: 302 }),
    () => new Response('', { status: 500 }),
    () => Response.json({ ticket: 1 }),
    () => Response.json({ ...issued, maximumInputTokens: undefined }),
  ])
    expect((await ticket({ reply })).failure).toContain('workspace_spending_unavailable')
})

const decision = { approvalId: 'mta_1', decision: 'approve' }
const decide = (body: unknown, reply?: () => Response) =>
  ticket({ program: decideRoamToolApprovalProgram, body, ...(reply ? { reply } : {}) })

test('a member sees and answers only what their own agents ask', async () => {
  const approvals = [{ approvalId: 'mta_1', calls: [] }]
  const listed = await ticket({
    program: roamToolApprovalsProgram,
    reply: () => Response.json({ approvals, more: 'not passed on' }),
  })
  expect(await listed.response?.json()).toEqual({ approvals })
  expect(listed.sent).toMatchObject([
    {
      url: 'https://spend.example/v1/model-endpoint/tool-approvals/list',
      body: {
        operation: 'model-endpoint.list-tool-approvals',
        workspaceId: WORKSPACE,
        parameters: { actorUserId: 'one' },
      },
    },
  ])
  const decided = await decide(decision)
  expect(await decided.response?.json()).toEqual({ decided: true })
  expect(decided.sent[0]).toMatchObject({
    url: 'https://spend.example/v1/model-endpoint/tool-approvals/decide',
    body: {
      operation: 'model-endpoint.decide-tool-approval',
      parameters: { ...decision, actorUserId: 'one' },
    },
  })
  for (const { sent } of [listed, decided]) {
    const claims = JSON.parse(Buffer.from(sent[0]!.token.split('.')[1]!, 'base64url').toString())
    expect(claims.scopes).toEqual(['model-endpoint:approve-tool'])
  }
})

test('an answer that says anything else is not sent on', async () => {
  for (const body of [
    undefined,
    {},
    { ...decision, decision: 'always' },
    { ...decision, approvalId: '../list' },
    { ...decision, actorUserId: 'two' },
  ]) {
    const { failure, sent } = await decide(body)
    expect(failure).toContain('invalid_request')
    expect(sent).toHaveLength(0)
  }
})

test('says whether a question is closed or could not be reached', async () => {
  const closed = await decide(decision, () => new Response('', { status: 409 }))
  expect(closed.failure).toContain('tool_approval_closed')
  for (const status of [403, 404, 500])
    expect((await decide(decision, () => new Response('', { status }))).failure).toContain(
      'workspace_spending_unavailable'
    )
  const odd = await ticket({ program: roamToolApprovalsProgram, reply: () => Response.json({}) })
  expect(odd.failure).toContain('workspace_spending_unavailable')
})
