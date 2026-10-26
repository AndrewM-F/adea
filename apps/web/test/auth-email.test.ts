import { expect, test } from 'bun:test'
import {
  classifyCloudflareAuthEmailFailure,
  createCloudflareAuthTransport,
  type AuthEmailDiagnostic,
} from '../src/server/auth-email'

test('verification and reset messages use the configured sender and exact validated callback', async () => {
  const sent: EmailMessageBuilder[] = []
  const email = {
    async send(message: EmailMessageBuilder) {
      sent.push(message)
      return { messageId: 'synthetic' }
    },
  } as SendEmail
  const transport = createCloudflareAuthTransport(email)
  for (const kind of ['verification', 'password-reset'] as const) {
    await transport.send(kind, {
      email: 'account@example.invalid',
      token: 'synthetic',
      url: `https://adea.dev/api/auth/${kind}?token=synthetic`,
    })
  }
  expect(sent.map((message) => message.from)).toEqual([
    { email: 'team@adea.dev', name: 'Adea' },
    { email: 'team@adea.dev', name: 'Adea' },
  ])
  expect(sent.map((message) => message.subject)).toEqual([
    'Verify your Adea email',
    'Reset your Adea password',
  ])
  expect(sent[0]?.text).toContain('https://adea.dev/api/auth/verification?token=synthetic')
  expect(sent[1]?.text).toContain('https://adea.dev/api/auth/password-reset?token=synthetic')
})

test('unknown provider refusal is classified generically and rethrown unchanged', async () => {
  const reported: AuthEmailDiagnostic[] = []
  const providerFailure = new Error('synthetic delivery refusal')
  const transport = createCloudflareAuthTransport(
    {
      async send() {
        throw providerFailure
      },
    } as SendEmail,
    (diagnostic) => reported.push(diagnostic)
  )
  await expect(
    transport.send('verification', {
      email: 'account@example.invalid',
      token: 'synthetic',
      url: 'https://adea.dev/api/auth/verify?token=synthetic',
    })
  ).rejects.toBe(providerFailure)
  expect(reported).toEqual([{ kind: 'verification', category: 'provider_other' }])
})

test('Cloudflare failure diagnostics include only exact allowlisted codes and categories', () => {
  const cases = [
    ['E_INTERNAL_SERVER_ERROR', 'service_unavailable'],
    ['E_SENDER_NOT_VERIFIED', 'sender_setup'],
    ['E_SENDER_DOMAIN_NOT_AVAILABLE', 'sender_setup'],
    ['E_RECIPIENT_NOT_ALLOWED', 'recipient_restriction'],
    ['E_RECIPIENT_SUPPRESSED', 'recipient_suppressed'],
    ['E_RATE_LIMIT_EXCEEDED', 'rate_limited'],
    ['E_DAILY_LIMIT_EXCEEDED', 'rate_limited'],
    ['E_ACCOUNT_SUSPENDED', 'account_suspended'],
    ['E_DELIVERY_FAILED', 'delivery_failed'],
  ] as const

  for (const [providerCode, category] of cases) {
    const diagnostic = classifyCloudflareAuthEmailFailure(
      'password-reset',
      Object.assign(new Error('secret message, recipient and callback'), {
        code: providerCode,
        response: 'raw provider response',
        recipient: 'private@example.invalid',
      })
    )
    expect(diagnostic).toEqual({ kind: 'password-reset', category, providerCode })
    expect(JSON.stringify(diagnostic)).not.toContain('secret')
    expect(JSON.stringify(diagnostic)).not.toContain('private@example.invalid')
    expect(JSON.stringify(diagnostic)).not.toContain('raw provider response')
  }
})

test('provider send logging receives only the safe diagnostic object', async () => {
  const sensitive = 'private@example.invalid https://adea.dev/api/auth/verify?token=secret'
  const providerFailure = Object.assign(new Error(sensitive), {
    code: 'E_RECIPIENT_NOT_ALLOWED',
    body: sensitive,
    cause: 'secret provider cause',
    response: sensitive,
    authorization: 'Bearer private credential',
  })
  const diagnostics: AuthEmailDiagnostic[] = []
  const transport = createCloudflareAuthTransport(
    {
      async send() {
        throw providerFailure
      },
    } as SendEmail,
    (diagnostic) => diagnostics.push(diagnostic)
  )

  await expect(
    transport.send('verification', {
      email: 'private@example.invalid',
      token: 'secret',
      url: 'https://adea.dev/api/auth/verify?token=secret',
    })
  ).rejects.toBe(providerFailure)
  expect(diagnostics).toEqual([
    {
      kind: 'verification',
      category: 'recipient_restriction',
      providerCode: 'E_RECIPIENT_NOT_ALLOWED',
    },
  ])
  expect(JSON.stringify(diagnostics)).not.toContain('private@example.invalid')
  expect(JSON.stringify(diagnostics)).not.toContain('https://adea.dev')
  expect(JSON.stringify(diagnostics)).not.toContain('secret')
  expect(JSON.stringify(diagnostics)).not.toContain('private credential')
})

test('unknown, non-string and accessor codes are not copied into diagnostics', () => {
  const unknown = classifyCloudflareAuthEmailFailure(
    'verification',
    Object.assign(new Error('private message'), { code: 'E_FUTURE_PROVIDER_CODE' })
  )
  expect(unknown).toEqual({ kind: 'verification', category: 'provider_other' })

  const nonString = classifyCloudflareAuthEmailFailure(
    'verification',
    Object.assign(new Error('private message'), { code: { value: 'E_RECIPIENT_NOT_ALLOWED' } })
  )
  expect(nonString).toEqual({ kind: 'verification', category: 'provider_other' })

  let getterCalled = false
  const throwingGetter = Object.defineProperty(new Error('private message'), 'code', {
    get() {
      getterCalled = true
      throw new Error('sensitive getter failure')
    },
  })
  expect(classifyCloudflareAuthEmailFailure('verification', throwingGetter)).toEqual({
    kind: 'verification',
    category: 'provider_other',
  })
  expect(getterCalled).toBe(false)

  const hostileProxy = new Proxy(
    {},
    {
      getOwnPropertyDescriptor() {
        throw new Error('sensitive proxy trap')
      },
    }
  )
  expect(classifyCloudflareAuthEmailFailure('verification', hostileProxy)).toEqual({
    kind: 'verification',
    category: 'provider_other',
  })
})

test('diagnostic sink failure cannot mask the original transport failure', async () => {
  const providerFailure = Object.assign(
    new Error('private recipient, callback token, and provider text'),
    { code: 'E_RECIPIENT_NOT_ALLOWED' }
  )
  const transport = createCloudflareAuthTransport(
    {
      async send() {
        throw providerFailure
      },
    } as SendEmail,
    () => {
      throw new Error('diagnostic sink failure')
    }
  )

  await expect(
    transport.send('verification', {
      email: 'account@example.invalid',
      token: 'synthetic-token',
      url: 'https://adea.dev/api/auth/verify?token=synthetic-token',
    })
  ).rejects.toBe(providerFailure)
})
