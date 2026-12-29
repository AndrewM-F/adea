import { expect, test } from 'bun:test'
import {
  authEmailDiagnosticNeedsOperator,
  classifyCloudflareAuthEmailFailure,
  createCloudflareAuthTransport,
  createResendAuthTransport,
  reportAuthEmailDiagnostic,
  selectAuthEmailTransport,
  type AuthEmailDiagnostic,
} from '../src/server/auth-email'

test('provider selection defaults to Cloudflare and fails closed on missing or unknown configuration', async () => {
  let cloudflareCalls = 0
  const cloudflare = {
    async send() {
      cloudflareCalls += 1
    },
  } as unknown as SendEmail
  const message = {
    email: 'test@example.invalid',
    token: 'synthetic',
    url: 'https://octy.ink/callback',
  }
  await selectAuthEmailTransport({ cloudflare })!.send('verification', message)
  expect(cloudflareCalls).toBe(1)
  expect(selectAuthEmailTransport({ provider: 'resend', cloudflare })).toBeUndefined()
  expect(selectAuthEmailTransport({ provider: 'unknown', cloudflare })).toBeUndefined()
  let resendCalls = 0
  const request = (async () => {
    resendCalls += 1
    return new Response('failure', { status: 500 })
  }) as typeof fetch
  await expect(
    selectAuthEmailTransport({
      provider: 'resend',
      resendKey: 'synthetic',
      cloudflare,
      request,
    })!.send('verification', message)
  ).rejects.toThrow()
  expect(resendCalls).toBe(1)
  expect(cloudflareCalls).toBe(1)
})

test('Resend sends validated verification and reset messages using the existing sender', async () => {
  const requests: Array<{ url: string; init?: RequestInit }> = []
  const request = (async (url: string | URL | Request, init?: RequestInit) => {
    requests.push({ url: String(url), init })
    return new Response('{}', { status: 200 })
  }) as typeof fetch
  const transport = createResendAuthTransport('synthetic-key', request)
  for (const kind of ['verification', 'password-reset'] as const) {
    await transport.send(kind, {
      email: 'account@example.invalid',
      token: 'synthetic',
      url: 'https://octy.ink/callback',
    })
  }
  expect(requests).toHaveLength(2)
  expect(requests[0]?.url).toBe('https://api.resend.com/emails')
  expect(requests[0]?.init?.redirect).toBe('manual')
  const body = JSON.parse(String(requests[0]?.init?.body))
  expect(body.from).toBe('ADEA <team@adea.dev>')
  expect(body.to).toEqual(['account@example.invalid'])
  expect(body.text).toContain('https://octy.ink/callback')
  expect(JSON.parse(String(requests[1]?.init?.body)).subject).toBe('Reset your ADEA password')
})

test('both providers tell the owner of a taken address how to get in', async () => {
  const bodies: Array<{ subject: string; text: string }> = []
  const request = (async (_url: string | URL | Request, init?: RequestInit) => {
    bodies.push(JSON.parse(String(init?.body)))
    return new Response('{}', { status: 200 })
  }) as typeof fetch
  const cloudflare = {
    async send(message: { subject: string; text: string }) {
      bodies.push(message)
    },
  } as unknown as SendEmail
  const notice = { email: 'owner@example.invalid', url: 'https://octy.ink/auth/reset-password' }
  await createResendAuthTransport('synthetic-key', request).send('existing-account', notice)
  await createCloudflareAuthTransport(cloudflare).send('existing-account', notice)

  expect(bodies).toHaveLength(2)
  for (const { subject, text } of bodies) {
    expect(subject).toBe('You already have an ADEA account')
    expect(text).toContain('https://octy.ink/auth/sign-in\n')
    expect(text).toContain('https://octy.ink/auth/reset-password\n')
  }
})

test('Resend failures remain generic and do not retry', async () => {
  let calls = 0
  const request = (async () => {
    calls += 1
    return new Response('private provider response', { status: 500 })
  }) as typeof fetch
  const transport = createResendAuthTransport('synthetic-key', request)
  await expect(
    transport.send('verification', {
      email: 'private@example.invalid',
      token: 'synthetic',
      url: 'https://octy.ink/callback',
    })
  ).rejects.toThrow('Authentication email delivery failed')
  expect(calls).toBe(1)
})

test('a network failure is sanitized and is not retried', async () => {
  let calls = 0
  const request = (async () => {
    calls += 1
    throw new Error('private provider response and credential')
  }) as typeof fetch
  await expect(
    createResendAuthTransport('synthetic-key', request).send('verification', {
      email: 'private@example.invalid',
      token: 'synthetic',
      url: 'https://octy.ink/callback',
    })
  ).rejects.toThrow('Authentication email delivery failed')
  expect(calls).toBe(1)
})

test('Resend diagnostics classify failures without exposing private data or retrying', async () => {
  const cases = [
    [302, 'provider_other'],
    [401, 'provider_auth_rejected'],
    [403, 'provider_auth_rejected'],
    [429, 'rate_limited'],
    [500, 'service_unavailable'],
    [503, 'service_unavailable'],
    [400, 'provider_other'],
  ] as const
  for (const [status, category] of cases) {
    const diagnostics: AuthEmailDiagnostic[] = []
    let calls = 0
    const request = (async () => {
      calls += 1
      return new Response('private response credential', { status })
    }) as typeof fetch
    const transport = createResendAuthTransport('private-key', request, (d) => diagnostics.push(d))
    await expect(
      transport.send('verification', {
        email: 'private@example.invalid',
        token: 'private-token',
        url: 'https://private.invalid/link',
      })
    ).rejects.toThrow('Authentication email delivery failed')
    expect(calls).toBe(1)
    expect(diagnostics).toEqual([{ kind: 'verification', category }])
    expect(JSON.stringify(diagnostics)).not.toContain('private')
  }
  const diagnostics: AuthEmailDiagnostic[] = []
  const failed = (async () => {
    throw new Error('private credential')
  }) as typeof fetch
  const transport = createResendAuthTransport('private-key', failed, (d) => diagnostics.push(d))
  await expect(
    transport.send('password-reset', {
      email: 'private@example.invalid',
      token: 'private-token',
      url: 'https://private.invalid/link',
    })
  ).rejects.toThrow('Authentication email delivery failed')
  expect(diagnostics).toEqual([{ kind: 'password-reset', category: 'provider_network_error' }])
  expect(JSON.stringify(diagnostics)).not.toContain('private')
  const badSink = createResendAuthTransport('private-key', failed, () => {
    throw new Error('private sink')
  })
  await expect(
    badSink.send('verification', {
      email: 'private@example.invalid',
      token: 'private-token',
      url: 'https://private.invalid/link',
    })
  ).rejects.toThrow('Authentication email delivery failed')
})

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
    { email: 'team@adea.dev', name: 'ADEA' },
    { email: 'team@adea.dev', name: 'ADEA' },
  ])
  expect(sent.map((message) => message.subject)).toEqual([
    'Verify your ADEA email',
    'Reset your ADEA password',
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

test('a revoked Resend key (401) fails the send and raises an operator alert (#247)', async () => {
  const diagnostics: AuthEmailDiagnostic[] = []
  const transport = createResendAuthTransport(
    'revoked-synthetic-key',
    (async () => new Response('{"name":"validation_error"}', { status: 401 })) as typeof fetch,
    (diagnostic) => diagnostics.push(diagnostic)
  )
  const message = {
    email: 'person@example.invalid',
    token: 'synthetic',
    url: 'https://octy.ink/api/auth/verify-email?token=synthetic&callbackURL=%2F',
  }

  // The rejection is what the auth request path turns into a retryable 503 (packages/auth).
  await expect(transport.send('verification', message)).rejects.toThrow(
    'Authentication email delivery failed'
  )
  expect(diagnostics).toEqual([{ kind: 'verification', category: 'provider_auth_rejected' }])
  expect(authEmailDiagnosticNeedsOperator(diagnostics[0]!)).toBe(true)

  const logged: unknown[][] = []
  const original = console.error
  console.error = (...args: unknown[]) => void logged.push(args)
  try {
    reportAuthEmailDiagnostic(diagnostics[0]!)
    reportAuthEmailDiagnostic({ kind: 'password-reset', category: 'recipient_suppressed' })
  } finally {
    console.error = original
  }
  expect(logged.map((entry) => entry[0])).toEqual([
    '[auth-email] ALERT delivery blocked until configuration is fixed',
    '[auth-email] delivery failure',
  ])
})
