// The deployed fresh-account runbook is run by an operator against production, never here. These
// cases drive it against an in-memory deployment that follows the contract, and against
// deployments that break one rule each, so a broken deployment cannot pass the runbook.
import { createHash } from 'node:crypto'
import { describe, expect, test } from 'bun:test'

import {
  parseArguments,
  runDeployedFreshAccountAcceptance,
  type HttpRequest,
  type HttpResponse,
  type Operator,
} from './deployed-fresh-account-acceptance'

const ORIGIN = 'https://octy.test'
const DESKTOP = 'http://127.0.0.1:4789'
const EMAIL = 'fresh+acceptance@example.test'

type Faults = Partial<{
  acceptHostileOrigin: boolean
  resetKeepsSessions: boolean
  noVerification: boolean
  replayableDesktopCode: boolean
  deletionWithoutPassword: boolean
  deletionKeepsDesktopSessions: boolean
}>

const reply = (status: number, body: unknown, headers: Record<string, string> = {}) => {
  const h = new Headers(headers)
  return { status, headers: h, body: body === undefined ? '' : JSON.stringify(body) }
}

const withSession = (status: number, body: unknown, token: string) => {
  const h = new Headers()
  h.append('set-cookie', `__Secure-better-auth.session_token=${token}; Path=/; HttpOnly; Secure`)
  return { status, headers: h, body: JSON.stringify(body) }
}

const cookieToken = (request: HttpRequest) =>
  /session_token=([^;]+)/.exec(request.headers?.cookie ?? '')?.[1] ?? ''

function fakeDeployment(faults: Faults = {}) {
  let counter = 0
  const id = (prefix: string) => `${prefix}${(++counter).toString().padStart(40, 'x')}`
  const user = { password: '', verified: false, exists: false }
  const sessions = new Map<string, string>() // token -> session id
  const verifyTokens = new Set<string>()
  const resetTokens = new Set<string>()
  const codes = new Map<string, { challenge: string; nonce: string }>()
  const desktopSessions = new Map<string, string>() // session id -> credential
  const outbox: Array<{ kind: 'verification' | 'reset'; url: string }> = []

  const desktopPrincipal = (request: HttpRequest) => {
    const [scheme, credential] = (request.headers?.authorization ?? '').split(' ')
    const sessionId = request.headers?.['x-adea-desktop-session'] ?? ''
    return scheme === 'Desktop' && desktopSessions.get(sessionId) === credential
  }
  const reachesAccount = (request: HttpRequest) =>
    user.exists && (desktopPrincipal(request) || sessions.has(cookieToken(request)))

  const signIn = () => {
    const token = id('tok')
    sessions.set(token, id('ses'))
    return token
  }

  async function transport(request: HttpRequest): Promise<HttpResponse> {
    const url = new URL(request.url)
    const body = request.body ? (JSON.parse(request.body) as Record<string, string>) : {}
    const origin = request.headers?.origin
    if (
      request.method === 'POST' &&
      url.pathname.startsWith('/api/auth/') &&
      !url.pathname.startsWith('/api/auth/desktop/') &&
      origin !== ORIGIN &&
      !faults.acceptHostileOrigin
    )
      return reply(403, { code: 'INVALID_ORIGIN' })
    const route = `${request.method} ${url.pathname}`
    switch (route) {
      case 'GET /auth/sign-in':
        return { status: 200, headers: new Headers(), body: '<html></html>' }
      case 'GET /auth/reset-password':
        return {
          status: 200,
          headers: new Headers(),
          body: '<meta name="referrer" content="no-referrer">',
        }
      case 'GET /api/auth/get-session': {
        const session = sessions.get(cookieToken(request))
        return session
          ? reply(200, {
              session: { id: session, token: cookieToken(request) },
              user: { email: EMAIL, emailVerified: user.verified },
            })
          : reply(200, null)
      }
      case 'POST /api/auth/sign-up/email': {
        user.exists = true
        user.password = body.password!
        if (faults.noVerification) {
          user.verified = true
          return withSession(200, { token: 'x' }, signIn())
        }
        const token = id('ver')
        verifyTokens.add(token)
        outbox.push({ kind: 'verification', url: `${ORIGIN}/api/auth/verify-email?token=${token}` })
        return reply(200, { token: null })
      }
      case 'POST /api/auth/sign-in/email': {
        if (!user.exists || body.password !== user.password)
          return reply(401, { code: 'INVALID_EMAIL_OR_PASSWORD' })
        if (!user.verified) return reply(403, { code: 'EMAIL_NOT_VERIFIED' })
        const token = signIn()
        return withSession(200, { token }, token)
      }
      case 'GET /api/auth/verify-email': {
        const token = url.searchParams.get('token') ?? ''
        if (!verifyTokens.delete(token)) return reply(400, { code: 'INVALID_TOKEN' })
        user.verified = true
        return withSession(200, { status: true }, signIn())
      }
      case 'GET /api/auth/list-sessions':
        return reply(
          200,
          [...sessions.keys()].map((token) => ({ token }))
        )
      case 'POST /api/auth/revoke-session':
        sessions.delete(body.token!)
        return reply(200, { status: true })
      case 'POST /api/auth/sign-out':
        sessions.delete(cookieToken(request))
        return reply(200, { success: true })
      case 'POST /api/auth/request-password-reset': {
        if (new URL(body.redirectTo!).origin !== ORIGIN)
          return reply(403, { code: 'INVALID_CALLBACK_URL' })
        const token = id('rst')
        resetTokens.add(token)
        outbox.push({
          kind: 'reset',
          url: `${ORIGIN}/api/auth/reset-password/${token}?callbackURL=${encodeURIComponent(body.redirectTo!)}`,
        })
        return reply(200, { status: true })
      }
      case `GET ${url.pathname.startsWith('/api/auth/reset-password/') ? url.pathname : '-'}`: {
        const token = url.pathname.split('/').pop()!
        const landing = new URL(url.searchParams.get('callbackURL')!)
        if (resetTokens.has(token)) landing.searchParams.set('token', token)
        else landing.searchParams.set('error', 'INVALID_TOKEN')
        return reply(302, undefined, { location: landing.href })
      }
      case 'POST /api/auth/reset-password': {
        if (!resetTokens.delete(body.token!)) return reply(400, { code: 'INVALID_TOKEN' })
        user.password = body.newPassword!
        if (!faults.resetKeepsSessions) sessions.clear()
        return reply(200, { status: true })
      }
      case 'OPTIONS /api/auth/desktop/exchange':
        return reply(origin === DESKTOP ? 204 : 403, undefined)
      case 'GET /api/auth/desktop/authorize': {
        if (url.searchParams.size !== 7) return reply(400, { error: 'invalid' })
        if (!sessions.has(cookieToken(request)))
          return reply(303, undefined, { location: '/auth/sign-in' })
        const code = id('cod')
        codes.set(code, {
          challenge: url.searchParams.get('code_challenge')!,
          nonce: url.searchParams.get('nonce')!,
        })
        const callback = `adea://auth/callback?code=${code}&nonce=${url.searchParams.get('nonce')}`
        return reply(303, undefined, {
          location: `/auth/desktop/complete#callback=${encodeURIComponent(callback)}`,
          'referrer-policy': 'no-referrer',
        })
      }
      case 'POST /api/auth/desktop/exchange': {
        if (origin !== DESKTOP) return reply(403, { error: 'origin' })
        const issued = codes.get(body.code!)
        if (!issued) return reply(400, { error: 'invalid' })
        if (!faults.replayableDesktopCode) codes.delete(body.code!)
        const challenge = createHash('sha256').update(body.codeVerifier!).digest('base64url')
        if (challenge !== issued.challenge) return reply(400, { error: 'invalid' })
        const sessionId = crypto.randomUUID()
        const credential = id('cred')
        desktopSessions.set(sessionId, credential)
        return reply(
          200,
          { credential, sessionId, expiresAt: new Date(Date.now() + 3_600_000).toISOString() },
          { 'access-control-allow-origin': DESKTOP }
        )
      }
      case 'POST /api/auth/desktop/refresh':
      case 'POST /api/auth/desktop/logout': {
        const [, credential] = (request.headers?.authorization ?? '').split(' ')
        const sessionId = request.headers?.['x-adea-desktop-session'] ?? ''
        if (desktopSessions.get(sessionId) !== credential)
          return reply(401, { error: 'unauthorized' })
        if (url.pathname.endsWith('logout')) {
          desktopSessions.delete(sessionId)
          return reply(204, undefined)
        }
        const next = id('cred')
        desktopSessions.set(sessionId, next)
        return reply(200, {
          credential: next,
          sessionId,
          expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
        })
      }
      case 'POST /api/workspaces/bootstrap':
        return sessions.has(cookieToken(request))
          ? reply(200, {
              activeWorkspace: { id: '00000000-0000-4000-8000-000000000001' },
              principal: { userId: '00000000-0000-4000-8000-000000000002' },
            })
          : reply(401, { error: 'unauthorized' })
      case 'GET /api/v1/account/summary':
        return reachesAccount(request)
          ? reply(200, { workspaces: [] })
          : reply(401, { error: 'unauthorized' })
      case `GET ${/^\/api\/v1\/workspaces\/[^/]+\/relay\/keyring$/.test(url.pathname) ? url.pathname : '-'}`:
        return reachesAccount(request)
          ? reply(200, { keyring: null })
          : reply(401, { error: 'unauthorized' })
      case 'POST /api/auth/delete-user': {
        if (!sessions.has(cookieToken(request))) return reply(401, { code: 'UNAUTHORIZED' })
        if (!faults.deletionWithoutPassword && (!body.password || 'token' in body))
          return reply(400, { code: 'PASSWORD_REQUIRED' })
        if (body.password !== undefined && body.password !== user.password)
          return reply(400, { code: 'INVALID_PASSWORD' })
        user.exists = false
        sessions.clear()
        if (!faults.deletionKeepsDesktopSessions) desktopSessions.clear()
        const headers = new Headers()
        headers.append('set-cookie', '__Secure-better-auth.session_token=; Max-Age=0; Path=/')
        return {
          status: 200,
          headers,
          body: JSON.stringify({ success: true, message: 'User deleted' }),
        }
      }
      default:
        return reply(404, { error: `no route ${route}` })
    }
  }
  return { transport, outbox, accountExists: () => user.exists }
}

function scriptedOperator(outbox: Array<{ kind: string; url: string }>, readback = '1,t') {
  const lines: string[] = []
  const operator: Operator = {
    say: (line) => lines.push(line),
    ask: async (question) => {
      if (question.includes('Verify your Adea email'))
        return outbox.findLast((m) => m.kind === 'verification')?.url ?? ''
      if (question.includes('Reset your Adea password'))
        return outbox.findLast((m) => m.kind === 'reset')?.url ?? ''
      if (question.includes('closed,memberships')) return 't,0,0,0'
      if (question.includes('expected 0')) return '0'
      return readback
    },
    confirm: async () => true,
  }
  return { operator, lines }
}

const failedSteps = (receipt: { steps: readonly { name: string; passed: boolean }[] }) =>
  receipt.steps.filter((step) => !step.passed).map((step) => step.name)

describe('deployed fresh-account runbook', () => {
  test('a deployment that follows the contract passes every step, and the receipt holds no secret', async () => {
    const deployment = fakeDeployment()
    const { operator } = scriptedOperator(deployment.outbox)
    const receipt = await runDeployedFreshAccountAcceptance({
      origin: ORIGIN,
      email: EMAIL,
      transport: deployment.transport,
      operator,
    })
    expect(failedSteps(receipt)).toEqual([])
    expect(receipt.status).toBe('passed')
    expect(receipt.passed).toBeGreaterThanOrEqual(30)
    const serialized = JSON.stringify(receipt)
    expect(serialized).not.toContain(EMAIL)
    expect(serialized).not.toMatch(/(tok|ver|rst|cod|cred)\d*x{10}/)
    expect(receipt.emailSha256).toBe(createHash('sha256').update(EMAIL).digest('hex'))
  })

  test('a rate limit is waited out and retried, never judged as the refusal a step expects', async () => {
    const deployment = fakeDeployment()
    let limited = 0
    const waits: number[] = []
    const transport = async (request: HttpRequest) => {
      // Rate-limit every first attempt of a sign-in or reset, as Better Auth does under load.
      if (/sign-in|reset-password$/.test(new URL(request.url).pathname) && limited++ % 2 === 0)
        return { status: 429, headers: new Headers({ 'x-retry-after': '7' }), body: '' }
      return deployment.transport(request)
    }
    const { operator } = scriptedOperator(deployment.outbox)
    const receipt = await runDeployedFreshAccountAcceptance({
      origin: ORIGIN,
      email: EMAIL,
      transport,
      operator,
      sleep: async (milliseconds) => void waits.push(milliseconds),
    })
    expect(failedSteps(receipt)).toEqual([])
    expect(waits.length).toBeGreaterThan(3)
    expect(waits.every((wait) => wait >= 7000)).toBe(true)
  })

  test('a limit that never clears fails the refusal steps instead of passing them', async () => {
    const deployment = fakeDeployment()
    const transport = async (request: HttpRequest) =>
      new URL(request.url).pathname.endsWith('reset-password') && request.method === 'POST'
        ? { status: 429, headers: new Headers({ 'x-retry-after': '1' }), body: '' }
        : deployment.transport(request)
    const { operator } = scriptedOperator(deployment.outbox)
    const receipt = await runDeployedFreshAccountAcceptance({
      origin: ORIGIN,
      email: EMAIL,
      transport,
      operator,
      sleep: async () => undefined,
    })
    expect(failedSteps(receipt)).toEqual(
      expect.arrayContaining(['reset.new_password_applied', 'reset.token_works_once'])
    )
  })

  test.each([
    ['acceptHostileOrigin', 'refuse.hostile_origin_sign_in'],
    ['resetKeepsSessions', 'reset.earlier_sessions_signed_out'],
    ['noVerification', 'signup.created_without_session'],
    ['replayableDesktopCode', 'desktop.replayed_code_refused'],
    ['deletionWithoutPassword', 'delete.password_required'],
    ['deletionKeepsDesktopSessions', 'delete.old_desktop_credential_refused'],
  ] as const)('a deployment with %s fails %s', async (fault, step) => {
    const deployment = fakeDeployment({ [fault]: true })
    const { operator } = scriptedOperator(deployment.outbox)
    const receipt = await runDeployedFreshAccountAcceptance({
      origin: ORIGIN,
      email: EMAIL,
      transport: deployment.transport,
      operator,
    })
    expect(receipt.status).toBe('failed')
    expect(failedSteps(receipt)).toContain(step)
  })

  test('the account is deleted only after the operator confirms, and a decline fails that row', async () => {
    const deployment = fakeDeployment()
    const { operator } = scriptedOperator(deployment.outbox)
    const declining: Operator = {
      ...operator,
      confirm: async (question) => !question.includes('Delete the test account'),
    }
    const receipt = await runDeployedFreshAccountAcceptance({
      origin: ORIGIN,
      email: EMAIL,
      transport: deployment.transport,
      operator: declining,
    })
    expect(deployment.accountExists()).toBe(true)
    expect(failedSteps(receipt)).toEqual(
      expect.arrayContaining(['delete.account_deleted', 'delete.sign_in_refused'])
    )
    expect(receipt.steps.find((step) => step.name === 'delete.password_required')?.passed).toBe(
      true
    )

    const confirming = fakeDeployment()
    const run = scriptedOperator(confirming.outbox)
    const deleted = await runDeployedFreshAccountAcceptance({
      origin: ORIGIN,
      email: EMAIL,
      transport: confirming.transport,
      operator: run.operator,
    })
    expect(confirming.accountExists()).toBe(false)
    expect(deleted.steps.at(-1)?.name).toBe('manual.readback_app_account_closed')
    expect(deleted.steps.filter((step) => step.name.startsWith('delete.'))).toHaveLength(7)
  })

  test('a pasted link on another origin is not followed, and a wrong readback fails its row', async () => {
    const deployment = fakeDeployment()
    const requested: string[] = []
    const transport = async (request: HttpRequest) => {
      requested.push(new URL(request.url).origin)
      return deployment.transport(request)
    }
    const operator: Operator = {
      say: () => undefined,
      ask: async (question) =>
        question.includes('count,verified')
          ? '0,f'
          : 'https://attacker.example.test/api/auth/verify-email?token=x',
      confirm: async () => false,
    }
    const receipt = await runDeployedFreshAccountAcceptance({
      origin: ORIGIN,
      email: EMAIL,
      transport,
      operator,
    })
    expect(new Set(requested)).toEqual(new Set([ORIGIN]))
    expect(failedSteps(receipt)).toEqual(
      expect.arrayContaining([
        'verify.email_link',
        'reset.email_link',
        'manual.packaged_desktop_sign_in',
        'manual.readback_one_verified_row',
        'delete.account_deleted',
        'manual.readback_auth_user_gone',
        'manual.readback_app_account_closed',
      ])
    )
  })
})

describe('command line', () => {
  const argv = [
    '--origin',
    'https://octy.ink',
    '--email',
    EMAIL,
    '--confirm-live',
    'octy.ink',
    '--out',
    'r.json',
  ]

  test('a confirmed interactive live run is accepted', () => {
    expect(parseArguments(argv, {}, true)).toEqual({
      origin: 'https://octy.ink',
      email: EMAIL,
      out: 'r.json',
    })
  })

  test('CI, no terminal, a missing or wrong confirmation and plain http are refused', () => {
    expect(() => parseArguments(argv, { CI: 'true' }, true)).toThrow('CI')
    expect(() => parseArguments(argv, {}, false)).toThrow('terminal')
    expect(() => parseArguments(argv.slice(0, 4).concat(['--out', 'r.json']), {}, true)).toThrow(
      '--confirm-live'
    )
    expect(() =>
      parseArguments(
        [
          '--origin',
          'https://octy.ink',
          '--email',
          EMAIL,
          '--confirm-live',
          'adea.dev',
          '--out',
          'r',
        ],
        {},
        true
      )
    ).toThrow('--confirm-live')
    expect(() =>
      parseArguments(
        [
          '--origin',
          'http://octy.ink',
          '--email',
          EMAIL,
          '--confirm-live',
          'octy.ink',
          '--out',
          'r',
        ],
        {},
        true
      )
    ).toThrow('https')
  })
})
