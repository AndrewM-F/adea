// The packaged `adea://auth/callback` receiver (docs/specs/desktop-auth.md
// "The callback"). The scheme is registered declaratively in
// `electrobun.config.ts` (`app.urlSchemes`); Electrobun delivers the
// OS-opened URL to the Bun main process through its `open-url` event. This
// module owns the strict validation of that URL and its single-use routing
// into the existing shell handoff:
//
//   OS URL -> validate -> bind to the pending PKCE attempt -> write
//   `desktop-state/auth-callback.json` (the file `desktop_auth_take_callback`
//   reads and clears) -> publish `desktop-auth-callback-ready`.
//
// The PKCE binding itself (state/nonce equality, expiry, consumed attempts,
// credential/duplicate rejection) is implemented once in
// `packages/auth/src/desktop.ts` and shared by the browser and the shell. This
// module adds the strict success/denial parameter triples, no fragment,
// no userinfo, and the delivery-layer single use
// that keeps a re-delivered callback out of the handoff twice.
//
// Binding is probed on a CLONE of the pending attempt, so its `used` flag is
// never flipped here: the renderer's `consumeAuthorization` stays the
// authoritative single-use consumer. If this module consumed the attempt, the
// existing handoff would then refuse its own valid callback.
import { mkdirSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import {
  consumeDesktopAuthorizationCallback,
  DESKTOP_CALLBACK_URI,
  DESKTOP_DEV_CALLBACK_URI,
  DesktopAuthorizationDeniedError,
  type DesktopAuthorizationAttempt,
  type DesktopCallbackUri,
} from '../../../../packages/auth/src/desktop'

export type { DesktopAuthorizationAttempt, DesktopCallbackUri }

/**
 * The one callback target this shell accepts. The live development app
 * (`bun run desktop:live`) registers `adea-dev://` instead of `adea://`
 * (electrobun.config.ts), so a sign-in it starts comes back to it and never
 * to an installed Adea.
 */
export function desktopAuthCallbackUrl(live: boolean): DesktopCallbackUri {
  return live ? DESKTOP_DEV_CALLBACK_URI : DESKTOP_CALLBACK_URI
}
/** The shell event that tells the renderer a callback is waiting in the handoff. */
export const DESKTOP_AUTH_CALLBACK_READY_EVENT = 'desktop-auth-callback-ready'
/**
 * The shell event that tells the renderer a callback was refused, with `{ reason }` (a
 * DesktopAuthCallbackRejection) and nothing else, so a waiting sign-in can stop waiting (#267).
 */
export const DESKTOP_AUTH_CALLBACK_REFUSED_EVENT = 'desktop-auth-callback-refused'

const DESKTOP_STATE_DIRECTORY = 'desktop-state'
const DESKTOP_AUTH_CALLBACK_FILE = 'auth-callback.json'
const DESKTOP_AUTH_CALLBACK_CODE = /^[A-Za-z0-9_-]{8,512}$/u
const DESKTOP_AUTH_CALLBACK_TOKEN = /^[A-Za-z0-9_-]{16,512}$/u
const EXPECTED_CALLBACK_PARAMETERS = ['code', 'nonce', 'state'] as const
// The authorize URL's forbidden set (docs/specs/desktop-auth.md) plus the bare
// `token` name. The exact-parameter check below already refuses every extra
// name; naming the credential set keeps the refusal typed and explicit.
const FORBIDDEN_CALLBACK_PARAMETERS = [
  'access_token',
  'id_token',
  'refresh_token',
  'session',
  'session_token',
  'token',
] as const

export type DesktopAuthCallbackRejection =
  | 'malformed'
  | 'untrusted-target'
  | 'credential-bearing'
  | 'duplicate-parameters'
  | 'unexpected-parameters'
  | 'fragment-present'
  | 'wrong-instance'
  | 'replay'
  | 'no-pending-attempt'
  | 'binding-failed'
  | 'delivery-failed'

export type DesktopAuthCallbackReceipt =
  | Readonly<{ status: 'delivered'; callback: string }>
  | Readonly<{ status: 'ignored'; reason: 'foreign-target' | 'other-attempt' }>
  /** Refused, and not known to be the waiting sign-in's: logged, and the wait goes on. */
  | Readonly<{ status: 'ignored'; reason: 'unmatched'; refusal: DesktopAuthCallbackRejection }>
  | Readonly<{ status: 'rejected'; reason: DesktopAuthCallbackRejection; detail?: string }>

/**
 * What the handoff write did. `delivered` (and a bare `void` return, for
 * callers that cannot fail) means the callback reached the handoff; `failed`
 * means it provably did not, so the binding is released and a later delivery
 * may retry; `unknown` means the write may or may not have landed, so the
 * binding is kept and is never retried.
 */
export type DesktopAuthCallbackDeliveryOutcome = 'delivered' | 'failed' | 'unknown'

export type DesktopAuthCallbackDelivery = Readonly<{
  rawUrl: string
  /**
   * The shell process this delivery was addressed to. Electrobun routes an
   * open-url to the running instance; a URL forwarded to any other instance
   * (the single-instance handoff) is refused rather than queued.
   */
  targetInstanceId: string
}>

export type ParsedDesktopAuthCallback =
  | Readonly<{ kind: 'callback'; callback: string; bindingKey: string }>
  | Readonly<{ kind: 'foreign' }>
  | Readonly<{
      kind: 'rejected'
      reason: DesktopAuthCallbackRejection
      detail?: string
    }>

/**
 * Strict callback parsing. Only this shell's callback target
 * (`adea://auth/callback`, or `adea-dev://auth/callback` in the live app) with exactly `code`,
 * `nonce`, and `state` (or `error=early_access` in place of `code`) survives;
 * every other URL is either foreign (another
 * scheme — file associations and ordinary links also arrive as open-url) or a
 * typed refusal. The returned `bindingKey` keys the receiver's replay ledger.
 */
export function parseDesktopAuthCallback(
  rawUrl: string,
  expectedTarget: DesktopCallbackUri = DESKTOP_CALLBACK_URI
): ParsedDesktopAuthCallback {
  if (typeof rawUrl !== 'string' || rawUrl.length === 0) {
    return { detail: 'callback url is empty', kind: 'rejected', reason: 'malformed' }
  }
  // A different scheme is not ours: Electrobun also emits file:// URLs for
  // registered document types and ordinary links may reach the same channel.
  if (!/^adea(?:-dev)?:/iu.test(rawUrl)) return { kind: 'foreign' }

  let url: URL
  try {
    url = new URL(rawUrl)
  } catch {
    return { detail: 'callback url cannot be parsed', kind: 'rejected', reason: 'malformed' }
  }

  if (url.username !== '' || url.password !== '') {
    return {
      detail: 'callback target carries credentials',
      kind: 'rejected',
      reason: 'credential-bearing',
    }
  }
  if (`${url.protocol}//${url.host}${url.pathname}` !== expectedTarget) {
    return {
      detail: `callback target is not ${expectedTarget}`,
      kind: 'rejected',
      reason: 'untrusted-target',
    }
  }
  if (url.hash !== '') {
    return {
      detail: 'callback carries a fragment',
      kind: 'rejected',
      reason: 'fragment-present',
    }
  }
  if (FORBIDDEN_CALLBACK_PARAMETERS.some((parameter) => url.searchParams.has(parameter))) {
    return {
      detail: 'callback carries a credential parameter',
      kind: 'rejected',
      reason: 'credential-bearing',
    }
  }

  const names = [...url.searchParams.keys()]
  if (new Set(names).size !== names.length) {
    return {
      detail: 'callback repeats a parameter',
      kind: 'rejected',
      reason: 'duplicate-parameters',
    }
  }
  const denial = url.searchParams.get('error') === 'early_access'
  const expected = denial ? ['error', 'nonce', 'state'] : EXPECTED_CALLBACK_PARAMETERS
  if (
    names.length !== expected.length ||
    expected.some((parameter) => !url.searchParams.has(parameter))
  ) {
    return {
      detail: 'callback must carry exactly code, nonce, and state',
      kind: 'rejected',
      reason: 'unexpected-parameters',
    }
  }

  const code = url.searchParams.get('code') ?? ''
  const nonce = url.searchParams.get('nonce') ?? ''
  const state = url.searchParams.get('state') ?? ''
  if (!denial && !DESKTOP_AUTH_CALLBACK_CODE.test(code)) {
    return { detail: 'callback code is invalid', kind: 'rejected', reason: 'malformed' }
  }
  if (!DESKTOP_AUTH_CALLBACK_TOKEN.test(nonce) || !DESKTOP_AUTH_CALLBACK_TOKEN.test(state)) {
    return {
      detail: 'callback nonce or state is invalid',
      kind: 'rejected',
      reason: 'malformed',
    }
  }

  return {
    bindingKey: `${nonce}.${state}`,
    callback: url.toString(),
    kind: 'callback',
  }
}

/**
 * Queue one validated callback into the existing handoff. The write is
 * owner-only and atomic (temp file + rename) so the renderer never reads a
 * half-written JSON string.
 */
export function writeDesktopAuthCallback(dataDir: string, callback: string): void {
  const directory = join(dataDir, DESKTOP_STATE_DIRECTORY)
  mkdirSync(directory, { mode: 0o700, recursive: true })
  const target = join(directory, DESKTOP_AUTH_CALLBACK_FILE)
  const temporary = `${target}.${process.pid}.tmp`
  writeFileSync(temporary, JSON.stringify(callback), { mode: 0o600 })
  renameSync(temporary, target)
}

/**
 * The shell log line for a callback receipt, naming this app's own callback (`adea-dev://` in the
 * developer app). Only the typed reason is written: the URL and `detail` can carry its parameters.
 */
export function desktopAuthCallbackReceiptLine(
  callbackUrl: DesktopCallbackUri,
  receipt: DesktopAuthCallbackReceipt
): string | undefined {
  if (receipt.status === 'delivered') return `desktop shell: queued the ${callbackUrl} handoff`
  const refusal =
    receipt.status === 'rejected'
      ? receipt.reason
      : receipt.reason === 'unmatched'
        ? receipt.refusal
        : undefined
  if (refusal) return `desktop shell: refused an ${callbackUrl} (${refusal})`
  return undefined
}

/** The shell log line for a handoff write that failed, by the error's code only. */
export function desktopAuthCallbackQueueFailureLine(
  callbackUrl: DesktopCallbackUri,
  error: unknown
): string {
  // The error's own text is not logged: a filesystem error can echo the path and payload.
  const code = error instanceof Error && 'code' in error ? String(error.code) : 'write failed'
  return `desktop shell: could not queue the ${callbackUrl} handoff (${code})`
}

const SIGN_IN_FAILURE_REASON = /^[a-z][a-z_]{0,39}$/u

/**
 * The shell log line for a sign-in the renderer could not finish after the callback reached it
 * (`desktop_auth_note_failure`). Only a reason code and an HTTP status are accepted, so nothing
 * from the callback, the code exchange or the server's answer can reach the log.
 */
export function desktopSignInFailureLine(args: unknown): string {
  const record = typeof args === 'object' && args !== null ? (args as Record<string, unknown>) : {}
  const reason =
    typeof record.reason === 'string' && SIGN_IN_FAILURE_REASON.test(record.reason)
      ? record.reason
      : 'unknown'
  const status =
    typeof record.status === 'number' &&
    Number.isInteger(record.status) &&
    record.status >= 100 &&
    record.status <= 599
      ? `, HTTP ${record.status}`
      : ''
  // The sign-in itself was saved; only its workspace did not open.
  if (reason === 'workspace_not_opened')
    return 'desktop shell: signed in, but the workspace did not open'
  return `desktop shell: sign-in did not finish (${reason}${status})`
}

export interface DesktopAuthCallbackReceiver {
  receive(delivery: DesktopAuthCallbackDelivery): Promise<DesktopAuthCallbackReceipt>
}

/**
 * The receiver. `loadAttempt` reads the existing pending PKCE attempt from the
 * shell's `desktop_auth_attempt_load` record; `deliver` routes a validated
 * callback into the shell handoff. The receiver never consumes the attempt and
 * never sees a credential: only the callback URL is delivered.
 *
 * A delivery reserves the attempt's state/nonce binding synchronously, before
 * any await, so concurrent open-url events cannot both claim the one pending
 * attempt: the second sees the claim and is refused as replay. The claim is
 * kept once the handoff write has happened (or may have happened) and released
 * only for a proven no-write (no pending attempt, a failed binding probe, or a
 * `failed` delivery outcome), so a legitimate retry cannot double-queue.
 */
export function createDesktopAuthCallbackReceiver({
  callbackUrl = DESKTOP_CALLBACK_URI,
  instanceId,
  loadAttempt,
  deliver,
  now = Date.now,
  onReceipt,
}: {
  /** This shell's callback target; any other target is refused. */
  callbackUrl?: DesktopCallbackUri
  instanceId: string
  loadAttempt: () =>
    | Promise<DesktopAuthorizationAttempt | null>
    | DesktopAuthorizationAttempt
    | null
  deliver: (
    callback: string
  ) =>
    | DesktopAuthCallbackDeliveryOutcome
    | void
    | Promise<DesktopAuthCallbackDeliveryOutcome | void>
  now?: () => number
  onReceipt?: (receipt: DesktopAuthCallbackReceipt) => void
}): DesktopAuthCallbackReceiver {
  // One delivery per pending attempt. Keyed by the attempt's state/nonce, so a
  // second URL that matches the same attempt - even with a different code -
  // cannot reach the handoff. This doubles as the in-flight reservation and the
  // delivered ledger; the attempt itself stays untouched for the renderer's
  // single-use consume.
  const claimedBindings = new Set<string>()

  async function receive(
    delivery: DesktopAuthCallbackDelivery
  ): Promise<DesktopAuthCallbackReceipt> {
    const receipt = await route(delivery)
    onReceipt?.(receipt)
    return receipt
  }

  /** Whether a URL carries the waiting attempt's `state`; undefined with no attempt to compare. */
  async function isForWaitingAttempt(rawUrl: string): Promise<boolean | undefined> {
    try {
      const attempt = await loadAttempt()
      if (!attempt) return undefined
      return new URL(rawUrl).searchParams.getAll('state').includes(attempt.state)
    } catch {
      return undefined
    }
  }

  async function route({
    rawUrl,
    targetInstanceId,
  }: DesktopAuthCallbackDelivery): Promise<DesktopAuthCallbackReceipt> {
    const parsed = parseDesktopAuthCallback(rawUrl, callbackUrl)
    if (parsed.kind === 'foreign') return { reason: 'foreign-target', status: 'ignored' }
    if (parsed.kind === 'rejected') {
      // Any page can open this scheme, so only a URL with the attempt's own `state` ends its wait.
      if (!(await isForWaitingAttempt(rawUrl)))
        return { reason: 'unmatched', refusal: parsed.reason, status: 'ignored' }
      return {
        ...(parsed.detail ? { detail: parsed.detail } : {}),
        reason: parsed.reason,
        status: 'rejected',
      }
    }
    if (targetInstanceId !== instanceId) return { reason: 'wrong-instance', status: 'rejected' }

    // Reserve the binding before the first await. Everything below this line
    // can yield, so a concurrent delivery that reaches here after this point
    // must observe the claim rather than race it to the handoff.
    if (claimedBindings.has(parsed.bindingKey)) {
      // Another sign-in's link opened twice leaves the one that waits now alone.
      if ((await isForWaitingAttempt(rawUrl)) === false)
        return { reason: 'other-attempt', status: 'ignored' }
      return { reason: 'replay', status: 'rejected' }
    }
    claimedBindings.add(parsed.bindingKey)
    const release = () => claimedBindings.delete(parsed.bindingKey)

    let attempt: DesktopAuthorizationAttempt | null
    try {
      attempt = await loadAttempt()
    } catch {
      release()
      return { reason: 'no-pending-attempt', status: 'rejected' }
    }
    if (!attempt) {
      // The callback may have outrun the renderer's attempt save; release so
      // the same binding can be delivered once the attempt exists.
      release()
      return { reason: 'no-pending-attempt', status: 'rejected' }
    }

    // A callback for some other sign-in (one an SSH machine's `adea login --begin` started, say,
    // opened in this computer's browser) is not this app's: ignore it, so a sign-in waiting here
    // is not abandoned and nothing is announced.
    if (new URL(parsed.callback).searchParams.get('state') !== attempt.state) {
      release()
      return { reason: 'other-attempt', status: 'ignored' }
    }

    try {
      // Probe the shared binding contract on a clone: this exercises the
      // consumed, expired, state, and nonce checks without marking the stored
      // attempt used. The renderer's consume is the one that consumes.
      consumeDesktopAuthorizationCallback({ ...attempt }, parsed.callback, now())
    } catch (error) {
      // A typed denial means the shared consumer validated this exact attempt.
      // As with success, only the renderer consumes the real attempt.
      if (!(error instanceof DesktopAuthorizationDeniedError)) {
        release()
        return {
          detail: error instanceof Error ? error.message : 'callback binding failed',
          reason: 'binding-failed',
          status: 'rejected',
        }
      }
    }

    let outcome: DesktopAuthCallbackDeliveryOutcome
    try {
      outcome = (await deliver(parsed.callback)) ?? 'delivered'
    } catch {
      // A thrown handoff write is ambiguous: it may have landed before it
      // threw. Keep the claim so a retry cannot double-queue the callback.
      return {
        detail: 'callback delivery outcome is unknown',
        reason: 'delivery-failed',
        status: 'rejected',
      }
    }
    if (outcome === 'failed') {
      // The handoff write provably did not happen; allow a later retry.
      release()
      return {
        detail: 'callback delivery did not occur',
        reason: 'delivery-failed',
        status: 'rejected',
      }
    }
    if (outcome === 'unknown') {
      // Possibly delivered; keep the claim and never retry.
      return {
        detail: 'callback delivery outcome is unknown',
        reason: 'delivery-failed',
        status: 'rejected',
      }
    }
    return { callback: parsed.callback, status: 'delivered' }
  }

  return { receive }
}
