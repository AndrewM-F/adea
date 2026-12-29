import { createEffect, createSignal, onCleanup, onSettled, Show } from 'solid-js'
import type * as AuthClient from '@adea-ai/auth/client'
import {
  createNoticeToast,
  dismissNotice,
  notifyError,
  notifyInfo,
} from '@adea-ai/app-ui/lib/notify'
import { Spinner } from '@adea-ai/ui/components/ui/spinner'
import { Button } from '@adea-ai/ui/components/ui/button'
import { FormField } from '@adea-ai/ui/components/ui/field'
import { Input } from '@adea-ai/ui/components/ui/input'
import { TextLink } from '@adea-ai/ui/components/ui/text-link'
import { ToggleGroup, ToggleGroupItem } from '@adea-ai/ui/components/ui/toggle-group'
import { Heading } from '@adea-ai/ui/components/ui/typography'
import { withOpenedFragment } from '../lib/desktop-auth-navigation'
import { keepFocus } from '../lib/form-focus'

type AuthMode = 'sign-in' | 'sign-up'
type AuthView = 'form' | 'check-email'

const LOAD_FAILURE_MESSAGE = 'Couldn’t load sign-in. Check your connection.'
const LINK_EXPIRED_MESSAGE = 'That link no longer works. Sign in to continue.'
const CHECK_EMAIL_MESSAGE = 'Check your inbox for a verification link.'
// Shown after every sign-up alike, so it does not tell anyone which addresses have an account.
const CHECK_SIGN_UP_EMAIL_MESSAGE =
  'Check your inbox for a link. If this email already has an account, sign in or reset your password.'
const RESEND_PENDING_LABEL = 'Requesting a verification link'
const RESEND_NOTICE_KEY = 'sign-in-resend'
const RESEND_GENERIC_MESSAGE = 'Check your inbox for a verification link.'
const RESEND_RATE_LIMIT_MESSAGE = 'Too many attempts. Wait a moment, then try again.'
const RESEND_DELIVERY_FAILED_MESSAGE =
  "We couldn't send the email right now. Try again in a few minutes."

/**
 * Maps a provider failure to copy the person can act on. The provider's own
 * message is never shown, so unknown causes fall back to a generic line.
 * @param code normalized provider error code, when one is available
 * @param mode the form mode that failed
 */
function messageForFailure(code: string | null, mode: AuthMode): string {
  switch (code) {
    case 'invalid_credentials':
    case 'invalid_email_or_password':
      return mode === 'sign-up'
        ? 'That email has an account. Sign in instead.'
        : 'Email or password is wrong.'
    case 'user_already_exists':
    case 'user_already_exists_use_another_email':
    case 'email_exists':
      return 'That email has an account. Sign in instead.'
    case 'weak_password':
    case 'password_too_short':
      return 'Use at least 8 characters.'
    case 'password_too_long':
      return 'Use at most 128 characters.'
    case 'email_address_invalid':
    case 'invalid_email':
      return 'Enter a valid email.'
    case 'over_request_rate_limit':
    case 'too_many_requests':
      return 'Too many attempts. Wait a moment, then try again.'
    case 'session_expired':
    case 'session_not_found':
      return 'Sign-in expired. Try again.'
    case 'validation_failed':
    case 'validation_error':
      // The provider's "already registered" code is normalized to this one, so
      // name the likely cause without asserting it.
      return mode === 'sign-up'
        ? 'Check the details, or sign in instead.'
        : 'Check the details and try again.'
    default:
      return mode === 'sign-up'
        ? 'Couldn’t create the account. Try again in a moment.'
        : 'Couldn’t sign you in. Try again in a moment.'
  }
}

type AuthClientModule = typeof AuthClient

function loadDefaultAuthClient(): Promise<AuthClientModule> {
  return import('@adea-ai/auth/client')
}

export function SignInForm(props: {
  returnTo: string
  /** True when a dead verification link opened this page. Signing in sends a new one if needed. */
  linkExpired?: boolean
  /** Loads the auth client. Defaults to the deferred chunk; tests inject their own. */
  loadAuthClient?: () => Promise<AuthClientModule>
}) {
  const [mode, setMode] = createSignal<AuthMode>('sign-in')
  const [view, setView] = createSignal<AuthView>('form')
  const [error, setError] = createSignal(props.linkExpired ? LINK_EXPIRED_MESSAGE : '')
  const [pending, setPending] = createSignal(false)
  const [interactiveReady, setInteractiveReady] = createSignal(false)
  const [resendPending, setResendPending] = createSignal(false)
  const [displayName, setDisplayName] = createSignal('')
  const [emailValue, setEmailValue] = createSignal('')
  const loadAuthClient = () => (props.loadAuthClient ?? loadDefaultAuthClient)()
  createNoticeToast(error, { key: 'sign-in-error' })
  let emailInput: HTMLInputElement | undefined
  let checkEmailTitle: HTMLHeadingElement | undefined
  let operationVersion = 0
  let isMounted = true
  // The page it signed in to is loading: the form stays busy rather than looking as if it did nothing.
  let isLeaving = false

  // Async auth completions must not change state or navigate after this view is
  // replaced. UI transitions also advance the version to invalidate work that
  // the user has explicitly left behind.
  onCleanup(() => {
    isMounted = false
    operationVersion += 1
  })

  // Going back can bring this page back as it was left.
  function returned(event: PageTransitionEvent) {
    if (!event.persisted || !isLeaving) return
    isLeaving = false
    setPending(false)
  }

  const isCurrentOperation = (version: number) => isMounted && version === operationVersion

  function invalidateOperations() {
    operationVersion += 1
    isLeaving = false
    setPending(false)
    setResendPending(false)
  }

  // A new return target leaves behind the work started for the old one.
  createEffect(
    () => props.returnTo,
    (returnTo, previous) => {
      if (previous === undefined || returnTo === previous) return
      invalidateOperations()
      dismissNotice(RESEND_NOTICE_KEY)
    }
  )

  // The auth client is a deferred chunk (it stays out of the workspace boot
  // graph on purpose); warm it at form mount so submit doesn't pay the import.
  // A failed warm-up is not reported here: submit loads the client again and
  // shows the load message if it still fails. Auth controls also stay disabled
  // until this mount: the browser can paint server HTML before the app's async
  // hydration finishes, and accepting a click in that gap silently loses it.
  onSettled(() => {
    setInteractiveReady(true)
    window.addEventListener('pageshow', returned)
    loadAuthClient().catch(() => undefined)
    // Removed here: the server drops the form without a window.
    return () => window.removeEventListener('pageshow', returned)
  })

  async function submit(event: SubmitEvent & { currentTarget: HTMLFormElement }) {
    event.preventDefault()
    if (pending()) return
    // Read the fields before pending is set: the inputs are disabled while
    // pending, and disabled controls are left out of FormData.
    const data = new FormData(event.currentTarget)
    const currentMode = mode()
    const name = String(data.get('name') ?? '').trim()
    const rawEmail = String(data.get('email') ?? '')
    const password = String(data.get('password') ?? '')
    setError('')
    const restoreFocus = keepFocus()
    setPending(true)
    const operation = ++operationVersion

    // Every step runs inside the try so any failure releases pending with a
    // message. The client import is inside it too: the chunk can fail to load
    // on a stale deploy or a dropped connection. Normalizing the email before
    // the request matters: invisible Unicode (non-breaking or zero-width spaces
    // from copy-paste) reads as a valid address but the provider rejects it.
    let auth: typeof AuthClient | undefined
    try {
      auth = await loadAuthClient()
      if (!isCurrentOperation(operation)) return
      const email = auth.normalizeEmail(rawEmail)
      setDisplayName(name)
      setEmailValue(email)
      const authentication = auth.createAuthClientAdapter()
      if (currentMode === 'sign-up') {
        await authentication.signUp({ email, name, password, callbackURL: props.returnTo })
      } else {
        await authentication.signIn({ email, password, callbackURL: props.returnTo })
      }
      if (!isCurrentOperation(operation)) return
      isLeaving = true
      window.location.assign(withOpenedFragment(props.returnTo))
    } catch (failure) {
      if (!isCurrentOperation(operation)) return
      const code = auth?.authErrorCode(failure) ?? null
      if (code === 'email_not_confirmed' || code === 'email_not_verified') {
        // Better Auth returns a token-less response for verification-pending
        // signups and synthetic duplicate signups. Keep the same generic
        // message for both, and never claim that the transport delivered mail.
        setView('check-email')
        dismissNotice(RESEND_NOTICE_KEY)
        queueMicrotask(() => {
          if (isCurrentOperation(operation) && view() === 'check-email') checkEmailTitle?.focus()
        })
      } else {
        setError(auth ? messageForFailure(code, currentMode) : LOAD_FAILURE_MESSAGE)
      }
    } finally {
      if (isCurrentOperation(operation) && !isLeaving) {
        setPending(false)
        restoreFocus()
      }
    }
  }

  function changeMode(nextMode: AuthMode) {
    if (nextMode !== mode()) invalidateOperations()
    setMode(nextMode)
    setError('')
  }

  function returnToForm(nextMode = mode()) {
    invalidateOperations()
    setMode(nextMode)
    setError('')
    dismissNotice(RESEND_NOTICE_KEY)
    setView('form')
    queueMicrotask(() => {
      if (isMounted && view() === 'form') emailInput?.focus()
    })
  }

  async function resendVerificationEmail() {
    if (pending() || resendPending() || view() !== 'check-email') return
    const email = emailValue()
    dismissNotice(RESEND_NOTICE_KEY)
    const restoreFocus = keepFocus()
    setResendPending(true)
    const operation = ++operationVersion
    let auth: typeof AuthClient | undefined

    try {
      auth = await loadAuthClient()
      if (!isCurrentOperation(operation)) return
      await auth.createAuthClientAdapter().resendVerificationEmail({
        email,
        callbackURL: props.returnTo,
      })
      if (!isCurrentOperation(operation)) return
      notifyInfo(RESEND_GENERIC_MESSAGE, { key: RESEND_NOTICE_KEY })
    } catch (failure) {
      if (!isCurrentOperation(operation)) return
      const code = auth?.authErrorCode(failure) ?? null
      if (code === 'over_request_rate_limit' || code === 'too_many_requests')
        notifyError(RESEND_RATE_LIMIT_MESSAGE, { key: RESEND_NOTICE_KEY })
      // No code means nobody answered. Every coded refusal stays generic: it could name an account.
      else if (code === null || code === 'email_delivery_failed')
        notifyError(RESEND_DELIVERY_FAILED_MESSAGE, { key: RESEND_NOTICE_KEY })
      else notifyInfo(RESEND_GENERIC_MESSAGE, { key: RESEND_NOTICE_KEY })
    } finally {
      if (isCurrentOperation(operation)) {
        setResendPending(false)
        restoreFocus()
      }
    }
  }

  return (
    <>
      <Show
        when={view() === 'check-email'}
        fallback={
          <>
            <ToggleGroup
              attached
              class="w-full"
              aria-label="Choose authentication mode"
              disabled={!interactiveReady()}
              value={mode()}
              onChange={(value: string | null) => {
                if (value === 'sign-in' || value === 'sign-up') changeMode(value)
              }}
            >
              <ToggleGroupItem class="flex-1" variant="outline" size="lg" value="sign-in">
                Sign in
              </ToggleGroupItem>
              <ToggleGroupItem class="flex-1" variant="outline" size="lg" value="sign-up">
                Create account
              </ToggleGroupItem>
            </ToggleGroup>

            <form class="mt-5 grid grid-cols-1 gap-4" onSubmit={submit}>
              <Show when={mode() === 'sign-up'}>
                <FormField label="Display name" controlId="name">
                  <Input
                    name="name"
                    autocomplete="name"
                    required
                    disabled={!interactiveReady() || pending()}
                    size="lg"
                    value={displayName()}
                    // Typing writes the draft, so a re-applied binding (the field disables while
                    // a submit runs) writes back what was typed, not an older value.
                    onInput={(event) => setDisplayName(event.currentTarget.value)}
                  />
                </FormField>
              </Show>

              <FormField label="Email" controlId="email">
                <Input
                  ref={(element) => (emailInput = element)}
                  name="email"
                  type="email"
                  autocomplete="email"
                  inputmode="email"
                  required
                  disabled={!interactiveReady() || pending()}
                  size="lg"
                  value={emailValue()}
                  onInput={(event) => setEmailValue(event.currentTarget.value)}
                />
              </FormField>

              <FormField label="Password" controlId="password">
                <Input
                  name="password"
                  type="password"
                  autocomplete={mode() === 'sign-up' ? 'new-password' : 'current-password'}
                  minlength={8}
                  required
                  disabled={!interactiveReady() || pending()}
                  size="lg"
                />
              </FormField>

              <Show when={mode() === 'sign-in'}>
                <p class="-mt-2 text-right text-sm">
                  <TextLink
                    href={`/auth/reset-password?returnTo=${encodeURIComponent(props.returnTo)}`}
                  >
                    Forgot your password?
                  </TextLink>
                </p>
              </Show>

              <Button type="submit" size="lg" disabled={!interactiveReady() || pending()}>
                <Show when={pending()}>
                  <Spinner size="inline" label={false} />
                </Show>
                <span class="truncate">
                  {mode() === 'sign-up' ? 'Create account and continue' : 'Sign in and continue'}
                </span>
              </Button>
            </form>
          </>
        }
      >
        <section class="grid gap-5" aria-labelledby="check-email-title">
          <div class="grid gap-1">
            <Heading
              as="h2"
              size="subsection"
              id="check-email-title"
              tabindex={-1}
              ref={(element) => (checkEmailTitle = element)}
            >
              Check your email
            </Heading>
            <p class="text-muted-foreground" role="status" aria-live="polite" aria-atomic="true">
              {mode() === 'sign-up' ? CHECK_SIGN_UP_EMAIL_MESSAGE : CHECK_EMAIL_MESSAGE}
            </p>
          </div>
          <div class="flex flex-wrap gap-2">
            <Button
              type="button"
              disabled={!interactiveReady() || resendPending()}
              onClick={resendVerificationEmail}
            >
              <Show when={resendPending()}>
                <Spinner size="inline" label={RESEND_PENDING_LABEL} />
              </Show>
              Send again
            </Button>
            <Button
              type="button"
              variant="outline"
              disabled={!interactiveReady()}
              onClick={() => returnToForm()}
            >
              Edit email
            </Button>
            <Show when={mode() === 'sign-up'}>
              <Button
                type="button"
                variant="ghost"
                disabled={!interactiveReady()}
                onClick={() => returnToForm('sign-in')}
              >
                Return to sign in
              </Button>
            </Show>
          </div>
        </section>
      </Show>
    </>
  )
}
