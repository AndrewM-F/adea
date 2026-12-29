import type {
  AuthMessageKind,
  AuthMessageTransport,
  AuthTransportMessage,
} from '@adea-ai/auth/server'

const AUTH_EMAIL_SENDER = 'team@adea.dev'

type AuthEmailFailureCategory =
  | 'service_unavailable'
  | 'sender_setup'
  | 'recipient_restriction'
  | 'recipient_suppressed'
  | 'rate_limited'
  | 'account_suspended'
  | 'delivery_failed'
  | 'provider_other'
  | 'provider_network_error'
  | 'provider_auth_rejected'
  | 'binding_unavailable'

export type AuthEmailDiagnostic = Readonly<{
  kind: AuthMessageKind
  category: AuthEmailFailureCategory
  providerCode?: string
}>

/**
 * Failures that block every send until an operator fixes configuration (a revoked or wrong
 * provider key, an unverified sender, a suspended account, a missing binding). These are logged
 * with an `[auth-email] ALERT` prefix so a log alert can page on them; the rest are per-message.
 */
const OPERATOR_ALERT_CATEGORIES: ReadonlySet<AuthEmailFailureCategory> = new Set([
  'provider_auth_rejected',
  'sender_setup',
  'account_suspended',
  'binding_unavailable',
])

/** True when the failure needs an operator, not a retry. */
export function authEmailDiagnosticNeedsOperator(diagnostic: AuthEmailDiagnostic): boolean {
  return OPERATOR_ALERT_CATEGORIES.has(diagnostic.category)
}

export type AuthEmailDiagnosticSink = (diagnostic: AuthEmailDiagnostic) => void

/** Exact codes documented at https://developers.cloudflare.com/email-service/api/send-emails/workers-api/#error-codes. */
const providerFailureCategories = new Map<string, AuthEmailFailureCategory>([
  ['E_INTERNAL_SERVER_ERROR', 'service_unavailable'],
  ['E_SENDER_NOT_VERIFIED', 'sender_setup'],
  ['E_SENDER_DOMAIN_NOT_AVAILABLE', 'sender_setup'],
  ['E_RECIPIENT_NOT_ALLOWED', 'recipient_restriction'],
  ['E_RECIPIENT_SUPPRESSED', 'recipient_suppressed'],
  ['E_RATE_LIMIT_EXCEEDED', 'rate_limited'],
  ['E_DAILY_LIMIT_EXCEEDED', 'rate_limited'],
  ['E_ACCOUNT_SUSPENDED', 'account_suspended'],
  ['E_DELIVERY_FAILED', 'delivery_failed'],
])

/** Read only exact, documented Cloudflare codes from data properties. */
export function classifyCloudflareAuthEmailFailure(
  kind: AuthEmailDiagnostic['kind'],
  error: unknown
): AuthEmailDiagnostic {
  let code: unknown
  try {
    let candidate = error
    for (
      let depth = 0;
      depth < 4 && typeof candidate === 'object' && candidate !== null;
      depth += 1
    ) {
      const descriptor = Object.getOwnPropertyDescriptor(candidate, 'code')
      if (descriptor) {
        // Never invoke a provider-controlled getter while collecting diagnostics.
        code = 'value' in descriptor ? descriptor.value : undefined
        break
      }
      candidate = Object.getPrototypeOf(candidate)
    }
  } catch {
    code = undefined
  }

  if (typeof code !== 'string') return { kind, category: 'provider_other' }
  const category = providerFailureCategories.get(code)
  if (!category) return { kind, category: 'provider_other' }
  return { kind, category, providerCode: code }
}

/** Emit only bounded metadata; a diagnostic sink must never affect delivery behavior. */
export function reportAuthEmailDiagnostic(
  diagnostic: AuthEmailDiagnostic,
  sink: AuthEmailDiagnosticSink = (safeDiagnostic) => {
    console.error(
      authEmailDiagnosticNeedsOperator(safeDiagnostic)
        ? '[auth-email] ALERT delivery blocked until configuration is fixed'
        : '[auth-email] delivery failure',
      safeDiagnostic
    )
  }
): void {
  try {
    sink(diagnostic)
  } catch {
    // Diagnostics are best-effort and cannot change the generic auth outcome.
  }
}

/** The subject and text of one message, the same whichever provider sends it. */
function authEmailContent(kind: AuthMessageKind, message: AuthTransportMessage) {
  if (kind === 'existing-account')
    return {
      subject: 'You already have an ADEA account',
      text: `Someone tried to create an ADEA account with this email address, but it already has one.\n\nIf it was you, sign in with this email:\n\n${new URL('/auth/sign-in', message.url).href}\n\nForgot your password? Reset it here:\n\n${message.url}\n\nIf it wasn't you, you can ignore this email.`,
    }
  const verification = kind === 'verification'
  return {
    subject: verification ? 'Verify your ADEA email' : 'Reset your ADEA password',
    text: `${verification ? 'Verify your email address' : 'Reset your password'} by opening this link:\n\n${message.url}\n\nIf you did not request this, you can ignore this email.`,
  }
}

/** Called only after the auth delivery boundary validates the recipient and callback. */
export function createCloudflareAuthTransport(
  email: SendEmail,
  diagnosticSink: AuthEmailDiagnosticSink = (diagnostic) => {
    reportAuthEmailDiagnostic(diagnostic)
  }
): AuthMessageTransport {
  return {
    async send(kind, message) {
      try {
        await email.send({
          from: { email: AUTH_EMAIL_SENDER, name: 'ADEA' },
          to: message.email,
          ...authEmailContent(kind, message),
        })
      } catch (error) {
        reportAuthEmailDiagnostic(classifyCloudflareAuthEmailFailure(kind, error), diagnosticSink)
        throw error
      }
    },
  }
}

/** Resend accepts the same validated message. Never log its response or retry via another provider. */
export function createResendAuthTransport(
  apiKey: string,
  request: typeof fetch = fetch,
  diagnosticSink: AuthEmailDiagnosticSink = (diagnostic) => reportAuthEmailDiagnostic(diagnostic)
): AuthMessageTransport {
  return {
    async send(kind, message) {
      let response: Response
      try {
        response = await request('https://api.resend.com/emails', {
          method: 'POST',
          // Workers supports manual redirects but not redirect: 'error'. A 3xx
          // response fails the response.ok check below without forwarding the key.
          redirect: 'manual',
          headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({
            from: `ADEA <${AUTH_EMAIL_SENDER}>`,
            to: [message.email],
            ...authEmailContent(kind, message),
          }),
        })
      } catch {
        reportAuthEmailDiagnostic({ kind, category: 'provider_network_error' }, diagnosticSink)
        throw new Error('Authentication email delivery failed')
      }
      if (!response.ok) {
        const category =
          response.status === 401 || response.status === 403
            ? 'provider_auth_rejected'
            : response.status === 429
              ? 'rate_limited'
              : response.status >= 500 && response.status <= 599
                ? 'service_unavailable'
                : 'provider_other'
        reportAuthEmailDiagnostic({ kind, category }, diagnosticSink)
        throw new Error('Authentication email delivery failed')
      }
    },
  }
}

/** Choose once per send. A failed or uncertain delivery is never retried elsewhere. */
export function selectAuthEmailTransport(options: {
  provider?: string | undefined
  resendKey?: string | undefined
  cloudflare?: SendEmail | undefined
  request?: typeof fetch | undefined
}): AuthMessageTransport | undefined {
  const provider = options.provider || 'cloudflare'
  if (provider === 'cloudflare') {
    return options.cloudflare ? createCloudflareAuthTransport(options.cloudflare) : undefined
  }
  if (provider === 'resend') {
    return options.resendKey
      ? createResendAuthTransport(options.resendKey, options.request)
      : undefined
  }
  return undefined
}
