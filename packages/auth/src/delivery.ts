/**
 * Provider-independent delivery of verification and password-reset messages.
 *
 * Better Auth owns token creation, storage, and single-use semantics; Adea owns
 * how the resulting link reaches the person. This boundary keeps the auth
 * service free of any specific mail transport (hosted provider, SMTP, or an
 * operator-run queue) and makes the delivery step injectable so tests can assert
 * it without ever sending real email or using live credentials.
 */

export type AuthDeliveryMessage = Readonly<{
  email: string
  /** When the single-use token stops being accepted, if the provider reports it. */
  expiresAt?: Date
  /** The single-use token, for providers that deliver a code instead of a link. */
  token: string
  /** The exact callback URL the person must open to finish the flow. */
  url: string
}>

export type AuthDeliveryKind = 'existing-account' | 'password-reset' | 'verification'

export interface AuthDelivery {
  /**
   * Tells the owner of `email` that somebody tried to create an account with it. The sign-up
   * answers as if it had made a new account, so only the inbox may say that there is one already.
   */
  sendExistingAccountNotice(message: Readonly<{ email: string }>): Promise<void>
  sendPasswordReset(message: AuthDeliveryMessage): Promise<void>
  sendVerificationEmail(message: AuthDeliveryMessage): Promise<void>
}

/**
 * Raised when verification or reset delivery is requested but no transport is
 * configured. It fails closed on purpose: silently dropping a verification or
 * reset message would strand a new signup with no way to continue.
 */
export class AuthDeliveryUnavailableError extends Error {
  constructor(kind: AuthDeliveryKind) {
    super(`No authentication delivery transport is configured for ${kind}`)
    this.name = 'AuthDeliveryUnavailableError'
  }
}

export type RecordedAuthDelivery = Readonly<{
  email: string
  expiresAt?: Date
  kind: AuthDeliveryKind
  /** Empty for a notice: it carries no single-use token or link. */
  token: string
  url: string
}>

/**
 * A delivery transport that records every message in memory. Synthetic and
 * local tests use it to prove a verification or reset was requested exactly
 * once, for the right address, without a network call.
 */
export function createRecordingAuthDelivery(): Readonly<{
  delivery: AuthDelivery
  sent: readonly RecordedAuthDelivery[]
}> {
  const sent: RecordedAuthDelivery[] = []
  const record = (kind: RecordedAuthDelivery['kind']) => async (message: AuthDeliveryMessage) => {
    sent.push(
      Object.freeze({
        email: message.email,
        ...(message.expiresAt ? { expiresAt: message.expiresAt } : {}),
        kind,
        token: message.token,
        url: message.url,
      })
    )
  }
  return Object.freeze({
    delivery: Object.freeze<AuthDelivery>({
      sendExistingAccountNotice: ({ email }) =>
        record('existing-account')({ email, token: '', url: '' }),
      sendPasswordReset: record('password-reset'),
      sendVerificationEmail: record('verification'),
    }),
    sent,
  })
}

/** A delivery wrapped so the request path can tell whether a send failed. */
export type TrackedAuthDelivery = Readonly<{
  delivery: AuthDelivery
  /** The kind of the first message whose send threw during this request, if any. */
  failure(): AuthDeliveryKind | null
}>

/**
 * Better Auth runs some sends through `runInBackgroundOrAwait`, which logs and
 * swallows a rejection, so a failed send would still answer `{status:true}`.
 * Wrapping the request's delivery lets the request path see the failure and
 * answer with a retryable error instead. The error still propagates unchanged.
 */
export function trackAuthDeliveryFailures(delivery: AuthDelivery): TrackedAuthDelivery {
  let failed: AuthDeliveryKind | null = null
  const track =
    <Message>(kind: AuthDeliveryKind, send: (message: Message) => Promise<void>) =>
    async (message: Message): Promise<void> => {
      try {
        await send(message)
      } catch (error) {
        failed ??= kind
        throw error
      }
    }
  return Object.freeze({
    delivery: Object.freeze<AuthDelivery>({
      sendExistingAccountNotice: track('existing-account', (message: Readonly<{ email: string }>) =>
        delivery.sendExistingAccountNotice(message)
      ),
      sendPasswordReset: track('password-reset', (message: AuthDeliveryMessage) =>
        delivery.sendPasswordReset(message)
      ),
      sendVerificationEmail: track('verification', (message: AuthDeliveryMessage) =>
        delivery.sendVerificationEmail(message)
      ),
    }),
    failure: () => failed,
  })
}

/**
 * The fail-closed default. Every send rejects so a missing transport surfaces
 * in the signup or reset flow instead of looking like a delivered message.
 */
export function createUnconfiguredDelivery(): AuthDelivery {
  return Object.freeze<AuthDelivery>({
    async sendExistingAccountNotice() {
      throw new AuthDeliveryUnavailableError('existing-account')
    },
    async sendPasswordReset() {
      throw new AuthDeliveryUnavailableError('password-reset')
    },
    async sendVerificationEmail() {
      throw new AuthDeliveryUnavailableError('verification')
    },
  })
}
