// Deployed fresh-account acceptance for #1561, run by an operator against the live web origin.
//
// THIS TOUCHES PRODUCTION. It creates one real account at an address the operator owns, asks the
// operator to paste the verification and password-reset links that arrive by email, and drives
// the deployed auth routes over HTTPS. It is never run by CI or by an agent: it refuses when `CI`
// is set, when standard input is not a terminal, and unless --confirm-live repeats the host.
//
//   bun scripts/ci/deployed-fresh-account-acceptance.ts \
//     --origin https://octy.ink --email <fresh address you own> \
//     --confirm-live octy.ink --out /path/to/P6-receipt.json
//
// What it proves, in order (each step is recorded with pass/fail and a short detail):
//   1. The sign-in and reset pages are served; an anonymous session reads null.
//   2. Refusals without an account: a hostile Origin on sign-in, a reset link that would land on
//      another origin, the desktop exchange preflight from an untrusted origin, a malformed
//      desktop authorize request.
//   3. Sign-up keeps verification on: no session until the emailed link is opened; sign-in
//      before verification is refused.
//   4. The verification email arrives (operator pastes the link); opening it verifies the
//      account and signs it in; an uncached session read shows emailVerified.
//   5. The session survives a re-read; a second session can be listed and revoked, and the
//      revoked one is refused while the first stays valid.
//   6. Desktop PKCE: authorize issues a code only in the completion fragment; a wrong verifier
//      and a replay are refused; the exchange issues a desktop session to the desktop origin;
//      refresh rotates it and the old credential is refused; logout ends it.
//   7. Password reset: the reset email arrives (operator pastes the link), it lands on the reset
//      page with its token, the token works once, every earlier session is signed out, the old
//      password stops working and the new one works.
//   8. Sign-out ends the last session.
//   9. Manual rows the operator answers: the packaged desktop app signs in through the browser
//      and survives a relaunch; the read-only database readback.
//  10. Account deletion, last: the account is provisioned in the app and gets a desktop session;
//      a delete without the password, or with a wrong one, is refused and changes nothing; after
//      the operator confirms, the product's own delete removes the account. Then it cannot sign
//      in, its old cookie and old desktop credential reach nothing (account summary, relay
//      keyring, desktop refresh), and two read-only readbacks show the Better Auth row gone and
//      the Adea row closed with no membership, desktop session or live machine.
//
// The receipt carries no password, cookie, token, code, credential or email address (only a
// SHA-256 of the address). The script refuses to write a receipt that contains any of them.

import { createHash, randomBytes } from 'node:crypto'
import { writeFileSync } from 'node:fs'
import { createInterface } from 'node:readline/promises'
import { Effect } from 'effect'

import {
  DESKTOP_TRUSTED_ORIGIN,
  HOSTILE_ORIGIN,
  desktopAuthorizePath,
  desktopExchangeRequest,
  desktopNonceAndState,
  desktopPkcePair,
  readDesktopSession,
  readIssuedAuthorizationCode,
  type ValidatedDesktopSession,
} from '../database/fresh-postgres-acceptance/desktop-auth-protocol'
import { hostNative, hostSync, runHostEffect, runHostMain } from '../tooling/host-effect.ts'

export const RECEIPT_KIND = 'deployed-fresh-account-acceptance'

export type HttpRequest = Readonly<{
  method: 'GET' | 'POST' | 'OPTIONS'
  url: string
  headers?: Readonly<Record<string, string>>
  body?: string
}>
export type HttpResponse = Readonly<{ status: number; headers: Headers; body: string }>
export type Transport = (request: HttpRequest) => Promise<HttpResponse>

/** The person running the acceptance. Answers are read from the terminal. */
export type Operator = Readonly<{
  say(line: string): void
  ask(question: string): Promise<string>
  confirm(question: string): Promise<boolean>
}>

export type StepRecord = Readonly<{ name: string; passed: boolean; detail: string }>

export type AcceptanceReceipt = Readonly<{
  kind: typeof RECEIPT_KIND
  origin: string
  emailSha256: string
  startedAt: string
  finishedAt: string
  steps: readonly StepRecord[]
  passed: number
  failed: number
  status: 'passed' | 'failed'
}>

export type AcceptanceInput = Readonly<{
  /** Waits between rate-limited attempts; tests pass a no-op. */
  sleep?: (milliseconds: number) => Promise<void>
  origin: string
  email: string
  transport: Transport
  operator: Operator
  now?: () => Date
  /** Desktop shell origin the deployment trusts. */
  desktopOrigin?: string
}>

/** A minimal cookie jar: one browser profile. */
class Jar {
  readonly #cookies = new Map<string, string>()
  apply(response: HttpResponse) {
    for (const raw of response.headers.getSetCookie()) {
      const pair = raw.split(';', 1)[0] ?? ''
      const index = pair.indexOf('=')
      if (index <= 0) continue
      const name = pair.slice(0, index).trim()
      const value = pair.slice(index + 1).trim()
      const expired = /max-age=0\b/i.test(raw) || value === ''
      if (expired) this.#cookies.delete(name)
      else this.#cookies.set(name, value)
    }
  }
  header(): string {
    return [...this.#cookies].map(([name, value]) => `${name}=${value}`).join('; ')
  }
  values(): string[] {
    return [...this.#cookies.values()]
  }
  hasSession(): boolean {
    return [...this.#cookies.keys()].some((name) => name.includes('session_token'))
  }
}

function json(body: string): Record<string, unknown> | null {
  try {
    const value = JSON.parse(body) as unknown
    return value && typeof value === 'object' && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : null
  } catch {
    return null
  }
}

function code(body: string): string {
  const value = json(body)?.code
  return typeof value === 'string' ? value : ''
}

/** A refusal by the application. A rate limit is not a refusal of what the step tested. */
const refused = (status: number) => status >= 400 && status < 500 && status !== 429

/** How many times a rate-limited request is sent again after the server's own wait. */
const RATE_LIMIT_RETRIES = 4

export const runDeployedFreshAccountAcceptanceEffect = (input: AcceptanceInput) =>
  Effect.gen(function* () {
    const origin = new URL(input.origin).origin
    const now = input.now ?? (() => new Date())
    const desktopOrigin = input.desktopOrigin ?? DESKTOP_TRUSTED_ORIGIN
    // The waits, the transport and the operator are the runbook's only effects.
    const pause = (milliseconds: number) =>
      input.sleep ? hostNative(() => input.sleep!(milliseconds)) : Effect.sleep(milliseconds)
    const transport = (request: HttpRequest) => hostNative(() => input.transport(request))
    const ask = (question: string) => hostNative(() => input.operator.ask(question))
    const confirm = (question: string) => hostNative(() => input.operator.confirm(question))
    const startedAt = now().toISOString()
    const steps: StepRecord[] = []
    const secrets = new Set<string>([input.email])
    const keep = (value: string | undefined | null) => {
      if (value && value.length >= 6) secrets.add(value)
    }
    const password = randomBytes(18).toString('base64url')
    const nextPassword = randomBytes(18).toString('base64url')
    keep(password)
    keep(nextPassword)

    const record = (name: string, passed: boolean, detail: string) => {
      steps.push({ name, passed, detail })
      input.operator.say(`${passed ? 'PASS' : 'FAIL'}  ${name} — ${detail}`)
      return passed
    }

    const send = (
      method: HttpRequest['method'],
      path: string,
      options: { jar?: Jar; body?: unknown; headers?: Record<string, string>; url?: string } = {}
    ) =>
      Effect.gen(function* () {
        const headers: Record<string, string> = { ...options.headers }
        if (options.jar?.header()) headers.cookie = options.jar.header()
        if (options.body !== undefined) headers['content-type'] = 'application/json'
        const request: HttpRequest = {
          method,
          url: options.url ?? `${origin}${path}`,
          headers,
          ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
        }
        // Better Auth rate-limits sign-in and reset requests. The runbook waits as long as the
        // server says and sends the same request again, so a limit is never judged as a refusal.
        let response = yield* transport(request)
        for (let retry = 0; response.status === 429 && retry < RATE_LIMIT_RETRIES; retry += 1) {
          const seconds = Number(
            response.headers.get('x-retry-after') ?? response.headers.get('retry-after')
          )
          const wait = Math.min(Number.isFinite(seconds) && seconds > 0 ? seconds : 10, 90) * 1000
          input.operator.say(
            `rate limited on ${new URL(request.url).pathname}; waiting ${wait / 1000} s`
          )
          yield* pause(wait + 250)
          response = yield* transport(request)
        }
        options.jar?.apply(response)
        for (const value of options.jar?.values() ?? []) keep(value)
        return response
      })
    const sessionOf = (jar: Jar) =>
      Effect.gen(function* () {
        const response = yield* send('GET', '/api/auth/get-session?disableCookieCache=true', {
          jar,
        })
        const body = json(response.body)
        const session = body?.session as { id?: string } | undefined
        const user = body?.user as { email?: string; emailVerified?: boolean } | undefined
        return { status: response.status, sessionId: session?.id ?? null, user: user ?? null }
      })
    const signIn = (jar: Jar, secret: string) =>
      send('POST', '/api/auth/sign-in/email', {
        jar,
        headers: { origin },
        body: { email: input.email, password: secret },
      })
    const pastedLink = (question: string, path: RegExp) =>
      Effect.gen(function* () {
        const answer = (yield* ask(question)).trim()
        let link: URL
        try {
          link = new URL(answer)
        } catch {
          return null
        }
        keep(answer)
        return link.origin === origin && path.test(link.pathname) ? link : null
      })

    /** Signs a desktop in through the browser session in `jar`, the way section 6 does. */
    const issueDesktopSession = (jar: Jar) =>
      Effect.gen(function* () {
        const pkce = desktopPkcePair()
        const { nonce, state } = desktopNonceAndState()
        keep(pkce.verifier)
        const authorize = yield* send(
          'GET',
          desktopAuthorizePath({ challenge: pkce.challenge, nonce, state }),
          { jar }
        )
        const issued = readIssuedAuthorizationCode(authorize.headers.get('location') ?? '')
        keep(issued.code)
        const request = desktopExchangeRequest({
          code: issued.code,
          verifier: pkce.verifier,
          nonce,
          origin: desktopOrigin,
        })
        const exchanged = yield* send('POST', request.path, {
          headers: { origin: desktopOrigin },
          body: JSON.parse(request.body ?? '{}'),
        })
        const session = readDesktopSession(exchanged.body)
        keep(session?.credential)
        return session as ValidatedDesktopSession | null
      })

    // 1. Pages and anonymous reads.
    {
      const signInPage = yield* send('GET', '/auth/sign-in')
      record('page.sign_in', signInPage.status === 200, `HTTP ${signInPage.status}`)
      const resetPage = yield* send('GET', '/auth/reset-password')
      record(
        'page.reset_password',
        resetPage.status === 200 && resetPage.body.includes('no-referrer'),
        `HTTP ${resetPage.status}; no-referrer ${resetPage.body.includes('no-referrer')}`
      )
      const anonymous = yield* sessionOf(new Jar())
      record(
        'session.anonymous_null',
        anonymous.status === 200 && anonymous.sessionId === null,
        `HTTP ${anonymous.status}`
      )
    }

    // 2. Refusals that need no account.
    {
      const hostileSignIn = yield* send('POST', '/api/auth/sign-in/email', {
        headers: { origin: HOSTILE_ORIGIN, cookie: 'probe=1' },
        body: { email: input.email, password },
      })
      record(
        'refuse.hostile_origin_sign_in',
        hostileSignIn.status === 403,
        `HTTP ${hostileSignIn.status}`
      )
      const hostileReset = yield* send('POST', '/api/auth/request-password-reset', {
        headers: { origin },
        body: { email: input.email, redirectTo: `${HOSTILE_ORIGIN}/auth/reset-password` },
      })
      record(
        'refuse.reset_link_to_another_origin',
        hostileReset.status === 403,
        `HTTP ${hostileReset.status}`
      )
      const preflight = yield* send('OPTIONS', '/api/auth/desktop/exchange', {
        headers: { origin: HOSTILE_ORIGIN, 'access-control-request-method': 'POST' },
      })
      record(
        'refuse.desktop_preflight_untrusted_origin',
        [403, 405].includes(preflight.status) &&
          preflight.headers.get('access-control-allow-origin') !== HOSTILE_ORIGIN,
        `HTTP ${preflight.status}`
      )
      const malformed = yield* send('GET', '/api/auth/desktop/authorize?client=desktop')
      record(
        'refuse.desktop_authorize_malformed',
        malformed.status === 400,
        `HTTP ${malformed.status}`
      )
    }

    // 3. Sign-up keeps verification on.
    const first = new Jar()
    {
      const signUp = yield* send('POST', '/api/auth/sign-up/email', {
        jar: first,
        headers: { origin },
        body: { email: input.email, name: 'Acceptance', password },
      })
      record(
        'signup.created_without_session',
        signUp.status === 200 && !first.hasSession(),
        `HTTP ${signUp.status}; session cookie ${first.hasSession()}`
      )
      const early = yield* signIn(new Jar(), password)
      record(
        'signup.sign_in_refused_until_verified',
        early.status === 403 && code(early.body) === 'EMAIL_NOT_VERIFIED',
        `HTTP ${early.status} ${code(early.body)}`
      )
    }

    // 4. Verification email.
    let verified = false
    {
      const link = yield* pastedLink(
        `Open the inbox for the test address. Paste the link from "Verify your Adea email" (do not open it in a browser):`,
        /^\/api\/auth\/verify-email$/
      )
      if (!link) {
        record('verify.email_link', false, 'no verification link on this origin was pasted')
      } else {
        record(
          'verify.email_link',
          true,
          'the emailed link is the verify-email route on this origin'
        )
        const opened = yield* send('GET', '', { jar: first, url: link.href })
        record(
          'verify.link_signs_in',
          [200, 302, 303, 307].includes(opened.status) && first.hasSession(),
          `HTTP ${opened.status}; session cookie ${first.hasSession()}`
        )
        const session = yield* sessionOf(first)
        verified = session.user?.emailVerified === true && session.user.email === input.email
        record(
          'verify.email_verified_readback',
          verified,
          `emailVerified ${session.user?.emailVerified}`
        )
      }
    }

    // 5. Refresh, second session, revocation.
    if (!verified) yield* signIn(first, password)
    const firstSession = yield* sessionOf(first)
    {
      const again = yield* sessionOf(first)
      record(
        'session.survives_reread',
        firstSession.sessionId !== null && again.sessionId === firstSession.sessionId,
        firstSession.sessionId ? 'same session on an uncached re-read' : 'no session'
      )
      const second = new Jar()
      const secondSignIn = yield* signIn(second, password)
      const secondToken = json(secondSignIn.body)?.token
      keep(typeof secondToken === 'string' ? secondToken : null)
      const listed = yield* send('GET', '/api/auth/list-sessions', { jar: first })
      const sessions = (() => {
        try {
          return JSON.parse(listed.body) as unknown[]
        } catch {
          return []
        }
      })()
      record(
        'session.second_listed',
        secondSignIn.status === 200 && Array.isArray(sessions) && sessions.length >= 2,
        `sign-in HTTP ${secondSignIn.status}; ${Array.isArray(sessions) ? sessions.length : 0} sessions listed`
      )
      const revoke = yield* send('POST', '/api/auth/revoke-session', {
        jar: first,
        headers: { origin },
        body: { token: secondToken },
      })
      const afterRevoke = yield* sessionOf(second)
      const firstStill = yield* sessionOf(first)
      record(
        'session.revoked_one_refused_other_kept',
        revoke.status === 200 && afterRevoke.sessionId === null && firstStill.sessionId !== null,
        `revoke HTTP ${revoke.status}; revoked reads ${afterRevoke.sessionId === null ? 'null' : 'a session'}`
      )
    }

    // 6. Desktop PKCE.
    {
      const pkce = desktopPkcePair()
      const { nonce, state } = desktopNonceAndState()
      keep(pkce.verifier)
      const authorize = yield* send(
        'GET',
        desktopAuthorizePath({ challenge: pkce.challenge, nonce, state }),
        {
          jar: first,
        }
      )
      const location = authorize.headers.get('location') ?? ''
      const issued = readIssuedAuthorizationCode(location)
      keep(issued.code)
      const inFragmentOnly =
        issued.code !== '' && !new URL(location, origin).search.includes(issued.code)
      record(
        'desktop.authorize_issues_code_in_fragment',
        authorize.status === 303 &&
          inFragmentOnly &&
          authorize.headers.get('referrer-policy') === 'no-referrer',
        `HTTP ${authorize.status}`
      )
      const exchange = (verifier: string) => {
        const request = desktopExchangeRequest({
          code: issued.code,
          verifier,
          nonce,
          origin: desktopOrigin,
        })
        return send('POST', request.path, {
          headers: { origin: desktopOrigin },
          body: JSON.parse(request.body ?? '{}'),
        })
      }
      const wrong = yield* exchange(desktopPkcePair().verifier)
      record(
        'desktop.wrong_verifier_refused',
        refused(wrong.status) && readDesktopSession(wrong.body) === null,
        `HTTP ${wrong.status}`
      )
      // A refused wrong verifier may consume the code; ask for a fresh one if so.
      let exchanged = yield* exchange(pkce.verifier)
      let session: ValidatedDesktopSession | null = readDesktopSession(exchanged.body)
      if (!session) {
        const fresh = desktopPkcePair()
        const again = desktopNonceAndState()
        keep(fresh.verifier)
        const reauthorize = yield* send(
          'GET',
          desktopAuthorizePath({
            challenge: fresh.challenge,
            nonce: again.nonce,
            state: again.state,
          }),
          { jar: first }
        )
        const reissued = readIssuedAuthorizationCode(reauthorize.headers.get('location') ?? '')
        keep(reissued.code)
        const request = desktopExchangeRequest({
          code: reissued.code,
          verifier: fresh.verifier,
          nonce: again.nonce,
          origin: desktopOrigin,
        })
        exchanged = yield* send('POST', request.path, {
          headers: { origin: desktopOrigin },
          body: JSON.parse(request.body ?? '{}'),
        })
        session = readDesktopSession(exchanged.body)
      }
      keep(session?.credential)
      record(
        'desktop.exchange_issues_session',
        exchanged.status === 200 &&
          session !== null &&
          exchanged.headers.get('access-control-allow-origin') === desktopOrigin,
        `HTTP ${exchanged.status}`
      )
      const replay = yield* exchange(pkce.verifier)
      record(
        'desktop.replayed_code_refused',
        refused(replay.status) && readDesktopSession(replay.body) === null,
        `HTTP ${replay.status}`
      )
      const desktop = (action: 'refresh' | 'logout', current: ValidatedDesktopSession) =>
        send('POST', `/api/auth/desktop/${action}`, {
          headers: {
            authorization: `Desktop ${current.credential}`,
            'x-adea-desktop-session': current.sessionId,
            origin: desktopOrigin,
          },
        })
      if (session) {
        const refreshed = yield* desktop('refresh', session)
        const rotated = readDesktopSession(refreshed.body)
        keep(rotated?.credential)
        record(
          'desktop.refresh_rotates',
          refreshed.status === 200 &&
            rotated !== null &&
            rotated.sessionId === session.sessionId &&
            rotated.credential !== session.credential,
          `HTTP ${refreshed.status}`
        )
        const stale = yield* desktop('refresh', session)
        record('desktop.old_credential_refused', stale.status === 401, `HTTP ${stale.status}`)
        if (rotated) {
          const logout = yield* desktop('logout', rotated)
          const afterLogout = yield* desktop('refresh', rotated)
          record(
            'desktop.logout_ends_session',
            logout.status < 300 && afterLogout.status === 401,
            `logout HTTP ${logout.status}; refresh after HTTP ${afterLogout.status}`
          )
        } else record('desktop.logout_ends_session', false, 'no rotated desktop session')
      } else {
        for (const name of [
          'desktop.refresh_rotates',
          'desktop.old_credential_refused',
          'desktop.logout_ends_session',
        ])
          record(name, false, 'no desktop session was issued')
      }
    }

    // 7. Password reset.
    const last = new Jar()
    {
      const landing = `${origin}/auth/reset-password`
      const requested = yield* send('POST', '/api/auth/request-password-reset', {
        headers: { origin },
        body: { email: input.email, redirectTo: landing },
      })
      record('reset.requested', requested.status === 200, `HTTP ${requested.status}`)
      const link = yield* pastedLink(
        'Paste the link from "Reset your Adea password" (do not open it in a browser):',
        /^\/api\/auth\/reset-password\/[^/]+$/
      )
      let token = ''
      if (!link) {
        record('reset.email_link', false, 'no reset link on this origin was pasted')
      } else {
        record('reset.email_link', true, 'the emailed link is the reset callback on this origin')
        const opened = yield* send('GET', '', { url: link.href })
        const target = new URL(opened.headers.get('location') ?? '/', origin)
        token = target.searchParams.get('token') ?? ''
        keep(token)
        record(
          'reset.link_lands_on_reset_page',
          opened.status >= 300 &&
            opened.status < 400 &&
            target.origin === origin &&
            target.pathname === '/auth/reset-password' &&
            token !== '',
          `HTTP ${opened.status} to ${target.pathname}`
        )
      }
      const applied = yield* send('POST', '/api/auth/reset-password', {
        headers: { origin },
        body: { newPassword: nextPassword, token },
      })
      record('reset.new_password_applied', applied.status === 200, `HTTP ${applied.status}`)
      const replay = yield* send('POST', '/api/auth/reset-password', {
        headers: { origin },
        body: { newPassword: `${nextPassword}x`, token },
      })
      record('reset.token_works_once', refused(replay.status), `HTTP ${replay.status}`)
      const earlier = yield* sessionOf(first)
      record(
        'reset.earlier_sessions_signed_out',
        earlier.sessionId === null,
        earlier.sessionId === null
          ? 'the earlier session reads null'
          : 'the earlier session is still valid'
      )
      const old = yield* signIn(new Jar(), password)
      record('reset.old_password_refused', refused(old.status), `HTTP ${old.status}`)
      const fresh = yield* signIn(last, nextPassword)
      record(
        'reset.new_password_signs_in',
        fresh.status === 200 && last.hasSession(),
        `HTTP ${fresh.status}`
      )
    }

    // 8. Sign-out.
    {
      const cookie = last.header()
      const signOut = yield* send('POST', '/api/auth/sign-out', { jar: last, headers: { origin } })
      const reused = yield* send('GET', '/api/auth/get-session?disableCookieCache=true', {
        headers: { cookie },
      })
      record(
        'signout.session_ended',
        signOut.status === 200 && json(reused.body)?.session === undefined,
        `sign-out HTTP ${signOut.status}; the reused cookie reads ${json(reused.body)?.session === undefined ? 'null' : 'a session'}`
      )
    }

    // 9. Rows only a person can check.
    {
      record(
        'manual.packaged_desktop_sign_in',
        yield* confirm(
          'On the packaged desktop app: Sign in opens the browser, you sign in as the test address, the app is signed in; quit and relaunch and it is still signed in; Sign out works. Did all of that happen?'
        ),
        'operator answer'
      )
      input.operator.say(
        'Read-only readback on the Railway adea database (one row, emailVerified true):\n' +
          `  select count(*), bool_and("emailVerified") from auth."user" where email = '<test address>';`
      )
      record(
        'manual.readback_one_verified_row',
        (yield* ask('Paste the result as "count,verified" (expected 1,t):'))
          .replace(/\s/g, '')
          .toLowerCase() === '1,t',
        'operator answer'
      )
    }

    // 10. Account deletion: the last row. The product's own flow removes the test account.
    {
      const leaving = new Jar()
      const signedIn = yield* signIn(leaving, nextPassword)
      const bootstrap = yield* send('POST', '/api/workspaces/bootstrap', {
        jar: leaving,
        headers: { origin },
      })
      const boot = json(bootstrap.body)
      const home = (boot?.activeWorkspace as { id?: unknown } | null | undefined)?.id
      const userId = (boot?.principal as { userId?: unknown } | undefined)?.userId
      record(
        'delete.account_provisioned',
        signedIn.status === 200 && bootstrap.status === 200 && typeof home === 'string',
        `sign-in HTTP ${signedIn.status}; bootstrap HTTP ${bootstrap.status}`
      )
      const desktopSession = yield* issueDesktopSession(leaving)
      const asDesktop = (session: ValidatedDesktopSession) => ({
        authorization: `Desktop ${session.credential}`,
        'x-adea-desktop-session': session.sessionId,
        origin: desktopOrigin,
      })
      const summaryBefore = desktopSession
        ? yield* send('GET', '/api/v1/account/summary', { headers: asDesktop(desktopSession) })
        : null
      record(
        'delete.desktop_reaches_account_before',
        summaryBefore?.status === 200,
        summaryBefore ? `HTTP ${summaryBefore.status}` : 'no desktop session was issued'
      )

      const deleteWith = (body: unknown) =>
        send('POST', '/api/auth/delete-user', { jar: leaving, headers: { origin }, body })
      const noPassword = yield* deleteWith({})
      const wrongPassword = yield* deleteWith({ password: `${nextPassword}-wrong` })
      const kept = yield* sessionOf(leaving)
      record(
        'delete.password_required',
        noPassword.status === 400 &&
          code(noPassword.body) === 'PASSWORD_REQUIRED' &&
          refused(wrongPassword.status) &&
          code(wrongPassword.body) === 'INVALID_PASSWORD' &&
          kept.sessionId !== null,
        `no password HTTP ${noPassword.status} ${code(noPassword.body)}; wrong password HTTP ${wrongPassword.status} ${code(wrongPassword.body)}; session kept ${kept.sessionId !== null}`
      )

      const cookie = leaving.header()
      const confirmed = yield* confirm(
        'Delete the test account now through the product? This removes it for good.'
      )
      const deleted = confirmed ? yield* deleteWith({ password: nextPassword }) : null
      record(
        'delete.account_deleted',
        deleted?.status === 200 && json(deleted.body)?.success === true,
        deleted ? `HTTP ${deleted.status} ${code(deleted.body)}`.trim() : 'operator declined'
      )

      const again = yield* signIn(new Jar(), nextPassword)
      record('delete.sign_in_refused', refused(again.status), `HTTP ${again.status}`)
      const oldCookie = yield* send('GET', '/api/auth/get-session?disableCookieCache=true', {
        headers: { cookie },
      })
      const oldCookieSummary = yield* send('GET', '/api/v1/account/summary', {
        headers: { cookie, origin },
      })
      const oldCookieKeyring = yield* send(
        'GET',
        `/api/v1/workspaces/${String(home)}/relay/keyring`,
        {
          headers: { cookie, origin },
        }
      )
      record(
        'delete.old_session_refused',
        json(oldCookie.body)?.session === undefined &&
          oldCookieSummary.status === 401 &&
          oldCookieKeyring.status === 401,
        `session reads ${json(oldCookie.body)?.session === undefined ? 'null' : 'a session'}; summary HTTP ${oldCookieSummary.status}; keyring HTTP ${oldCookieKeyring.status}`
      )
      if (desktopSession) {
        const summary = yield* send('GET', '/api/v1/account/summary', {
          headers: asDesktop(desktopSession),
        })
        const keyring = yield* send('GET', `/api/v1/workspaces/${String(home)}/relay/keyring`, {
          headers: asDesktop(desktopSession),
        })
        const refresh = yield* send('POST', '/api/auth/desktop/refresh', {
          headers: asDesktop(desktopSession),
        })
        record(
          'delete.old_desktop_credential_refused',
          summary.status === 401 && keyring.status === 401 && refresh.status === 401,
          `summary HTTP ${summary.status}; keyring HTTP ${keyring.status}; refresh HTTP ${refresh.status}`
        )
      } else record('delete.old_desktop_credential_refused', false, 'no desktop session was issued')

      input.operator.say(
        'Read-only readback on the Railway adea database, Better Auth side (expected 0):\n' +
          `  select count(*) from auth."user" where email = '<test address>';`
      )
      record(
        'manual.readback_auth_user_gone',
        (yield* ask('Paste the count (expected 0):')).trim() === '0',
        'operator answer'
      )
      input.operator.say(
        'Read-only readback, Adea side (expected t,0,0,0: closed, no membership, no desktop session, no live machine):\n' +
          `  select u.disabled_at is not null, (select count(*) from app.workspace_memberships m where m.user_id = u.id), (select count(*) from app.desktop_sessions s where s.user_id = u.id), (select count(*) from app.runtime_nodes n where n.owner_user_id = u.id and n.revoked_at is null) from app.users u where u.id = '${typeof userId === 'string' ? userId : '<user id from the bootstrap>'}';`
      )
      record(
        'manual.readback_app_account_closed',
        (yield* ask(
          'Paste the result as "closed,memberships,sessions,machines" (expected t,0,0,0):'
        ))
          .replace(/\s/g, '')
          .toLowerCase() === 't,0,0,0',
        'operator answer'
      )
    }

    const failed = steps.filter((step) => !step.passed).length
    const receipt: AcceptanceReceipt = {
      kind: RECEIPT_KIND,
      origin,
      emailSha256: createHash('sha256').update(input.email).digest('hex'),
      startedAt,
      finishedAt: now().toISOString(),
      steps,
      passed: steps.length - failed,
      failed,
      status: failed === 0 ? 'passed' : 'failed',
    }
    const serialized = JSON.stringify(receipt)
    for (const secret of secrets) {
      if (serialized.includes(secret))
        return yield* Effect.fail(
          new Error('the receipt would carry a secret; refusing to return it')
        )
    }
    return receipt
  })

export function runDeployedFreshAccountAcceptance(
  input: AcceptanceInput
): Promise<AcceptanceReceipt> {
  return runHostEffect(runDeployedFreshAccountAcceptanceEffect(input))
}

/** Parses and checks the command line. Throws with a usage line on anything unsafe. */
export function parseArguments(
  argv: readonly string[],
  environment: Readonly<Record<string, string | undefined>>,
  interactive: boolean
): Readonly<{ origin: string; email: string; out: string }> {
  const value = (flag: string) => {
    const index = argv.indexOf(flag)
    return index >= 0 ? argv[index + 1] : undefined
  }
  const usage =
    'usage: bun scripts/ci/deployed-fresh-account-acceptance.ts --origin https://<host> --email <fresh address> --confirm-live <host> --out <receipt.json>'
  if (environment.CI) throw new Error('refusing to run in CI: this acceptance touches production')
  if (!interactive)
    throw new Error('refusing to run without a terminal: an operator answers each step')
  const rawOrigin = value('--origin')
  const email = value('--email')
  const out = value('--out')
  if (!rawOrigin || !email || !out) throw new Error(usage)
  const origin = new URL(rawOrigin)
  if (origin.protocol !== 'https:') throw new Error('the origin must be https')
  if (value('--confirm-live') !== origin.host) {
    throw new Error(`--confirm-live must repeat the host (${origin.host}) to confirm a live run`)
  }
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) throw new Error('the email is not an address')
  return { origin: origin.origin, email, out }
}

/** The live transport: plain HTTPS, redirects returned to the runbook unfollowed. */
const liveTransport: Transport = async (request) => {
  const response = await fetch(request.url, {
    method: request.method,
    headers: request.headers,
    body: request.body,
    redirect: 'manual',
  })
  return { status: response.status, headers: response.headers, body: await response.text() }
}

/** The live run: asks the operator at the terminal and writes the receipt only it can read. */
export const deployedFreshAccountAcceptanceMainEffect = (
  argv: readonly string[],
  environment: Record<string, string | undefined>,
  interactive: boolean
) =>
  Effect.scoped(
    Effect.gen(function* () {
      const { origin, email, out } = yield* hostSync(() =>
        parseArguments(argv, environment, interactive)
      )
      const terminal = yield* Effect.acquireRelease(
        hostSync(() => createInterface({ input: process.stdin, output: process.stdout })),
        (opened) => Effect.sync(() => opened.close())
      )
      const operator: Operator = {
        say: (line) => console.log(line),
        ask: (question) => terminal.question(`\n${question}\n> `),
        confirm: async (question) =>
          /^y(es)?$/i.test((await terminal.question(`\n${question} [y/N] `)).trim()),
      }
      const receipt = yield* runDeployedFreshAccountAcceptanceEffect({
        origin,
        email,
        transport: liveTransport,
        operator,
      })
      yield* hostSync(() =>
        writeFileSync(out, `${JSON.stringify(receipt, null, 2)}\n`, { mode: 0o600 })
      )
      console.log(
        `\n${receipt.status.toUpperCase()}: ${receipt.passed} passed, ${receipt.failed} failed. Receipt: ${out}`
      )
      process.exitCode = receipt.status === 'passed' ? 0 : 1
    })
  )

if (import.meta.main) {
  await runHostMain(
    deployedFreshAccountAcceptanceMainEffect(
      process.argv.slice(2),
      process.env,
      Boolean(process.stdin.isTTY)
    )
  )
}
