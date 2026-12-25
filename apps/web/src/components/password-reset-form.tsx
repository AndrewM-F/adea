import { createSignal, onCleanup, onSettled, Show } from 'solid-js'
import type * as AuthClient from '@adea-ai/auth/client'
import { createNoticeToast } from '@adea-ai/app-ui/lib/notify'
import { Spinner } from '@adea-ai/ui/components/ui/spinner'
import { Button } from '@adea-ai/ui/components/ui/button'
import { FormField } from '@adea-ai/ui/components/ui/field'
import { Input } from '@adea-ai/ui/components/ui/input'
import { TextLink } from '@adea-ai/ui/components/ui/text-link'

import { keepFocus } from '../lib/form-focus'

type AuthClientModule = typeof AuthClient

/** The page the emailed reset link lands on; Better Auth appends `?token=` or `?error=`. */
const PASSWORD_RESET_PATH = '/auth/reset-password'

const LOAD_FAILURE_MESSAGE = 'Couldn’t load. Check your connection.'
const REQUEST_SENT_MESSAGE = 'If that email has an account, a reset link is on its way.'
const REQUEST_FAILED_MESSAGE = 'Couldn’t send the link. Try again.'
const RATE_LIMIT_MESSAGE = 'Too many attempts. Wait a moment, then try again.'
const INVALID_LINK_MESSAGE = 'Link expired or used. Request a new one.'
const DONE_MESSAGE = 'Password changed. Sign in again.'

function loadDefaultAuthClient(): Promise<AuthClientModule> {
  return import('@adea-ai/auth/client')
}

function signInHref(returnTo: string | null): string {
  return returnTo ? `/auth/sign-in?returnTo=${encodeURIComponent(returnTo)}` : '/auth/sign-in'
}

function isRateLimit(code: string | null): boolean {
  return code === 'over_request_rate_limit' || code === 'too_many_requests'
}

/**
 * Forgotten-password flow. Without a token it asks for a reset link; the answer never says
 * whether the address has an account. With the emailed token it sets a new password once, and
 * the server signs out every session the account had. Provider messages are never shown.
 */
export function PasswordResetForm(props: {
  /** The emailed token, when the link was valid. */
  token: string | null
  /** True when Better Auth redirected here because the link was invalid or expired. */
  invalidLink: boolean
  /** A same-origin path to return to after signing in again. */
  returnTo: string | null
  /** The token was refused and the form asks for a new link instead. */
  onLinkRefused?: () => void
  /** Loads the auth client. Defaults to the deferred chunk; tests inject their own. */
  loadAuthClient?: () => Promise<AuthClientModule>
}) {
  const [phase, setPhase] = createSignal<'request' | 'requested' | 'choose' | 'done'>(
    props.token ? 'choose' : 'request'
  )
  /** Opened from Octy's Settings, whose way back is that page and not the sign-in form. */
  const fromSettings = () => props.returnTo?.startsWith('/settings/') ?? false
  const [error, setError] = createSignal(
    props.token ? '' : props.invalidLink ? INVALID_LINK_MESSAGE : ''
  )
  // Validation that belongs to one password field shows beside it; everything else is a toast.
  const [newPasswordError, setNewPasswordError] = createSignal('')
  const [confirmError, setConfirmError] = createSignal('')
  createNoticeToast(error, { key: 'password-reset-error' })
  const [notice, setNotice] = createSignal('')
  const [pending, setPending] = createSignal(false)
  const [interactiveReady, setInteractiveReady] = createSignal(false)
  const loadAuthClient = () => (props.loadAuthClient ?? loadDefaultAuthClient)()
  let isMounted = true
  let emailInput: HTMLInputElement | undefined
  onCleanup(() => (isMounted = false))
  onSettled(() => {
    setInteractiveReady(true)
    loadAuthClient().catch(() => undefined)
  })

  async function run(
    work: (auth: AuthClientModule) => Promise<void>,
    onFailure: (code: string | null) => void
  ) {
    if (pending()) return
    setError('')
    setNewPasswordError('')
    setConfirmError('')
    const restoreFocus = keepFocus()
    setPending(true)
    let auth: AuthClientModule | undefined
    try {
      auth = await loadAuthClient()
      await work(auth)
    } catch (failure) {
      if (!isMounted) return
      if (!auth) setError(LOAD_FAILURE_MESSAGE)
      else onFailure(auth.authErrorCode(failure))
    } finally {
      if (isMounted) {
        setPending(false)
        restoreFocus()
      }
    }
  }

  function requestLink(event: SubmitEvent & { currentTarget: HTMLFormElement }) {
    event.preventDefault()
    const rawEmail = String(new FormData(event.currentTarget).get('email') ?? '')
    void run(
      async (auth) => {
        const landing = new URL(PASSWORD_RESET_PATH, window.location.origin)
        if (props.returnTo) landing.searchParams.set('returnTo', props.returnTo)
        await auth.createAuthClientAdapter().requestPasswordReset({
          email: auth.normalizeEmail(rawEmail),
          redirectTo: landing.href,
        })
        if (!isMounted) return
        setNotice(REQUEST_SENT_MESSAGE)
        setPhase('requested')
      },
      // The server answers an unknown address exactly like a known one, so a failure here is
      // never about the account: it is the network, a rate limit or the service.
      (code) => setError(isRateLimit(code) ? RATE_LIMIT_MESSAGE : REQUEST_FAILED_MESSAGE)
    )
  }

  function choosePassword(event: SubmitEvent & { currentTarget: HTMLFormElement }) {
    event.preventDefault()
    const data = new FormData(event.currentTarget)
    const newPassword = String(data.get('new-password') ?? '')
    if (newPassword !== String(data.get('confirm-password') ?? '')) {
      setError('')
      setNewPasswordError('')
      setConfirmError('The two passwords do not match. Type the same password in both fields.')
      return
    }
    const token = props.token
    if (!token) return
    void run(
      async (auth) => {
        await auth.createAuthClientAdapter().resetPassword({ newPassword, token })
        if (!isMounted) return
        setNotice(DONE_MESSAGE)
        setPhase('done')
      },
      (code) => {
        if (code === 'invalid_token') {
          setError(INVALID_LINK_MESSAGE)
          setPhase('request')
          props.onLinkRefused?.()
          // After the form it was typed in is replaced and the pending state clears.
          queueMicrotask(() => queueMicrotask(() => emailInput?.focus()))
        } else if (code === 'password_too_short' || code === 'weak_password') {
          setNewPasswordError('Use at least 8 characters.')
        } else if (code === 'password_too_long') {
          setNewPasswordError('Use at most 128 characters.')
        } else if (isRateLimit(code)) setError(RATE_LIMIT_MESSAGE)
        else setError('ADEA could not change the password. Try again, or ask for a new link.')
      }
    )
  }

  return (
    <div class="mt-5 grid gap-4">
      <Show when={phase() === 'request'}>
        <form class="grid gap-4" onSubmit={requestLink} aria-label="Ask for a password reset link">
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
            />
          </FormField>
          <Button type="submit" size="lg" disabled={!interactiveReady() || pending()}>
            <Show when={pending()}>
              <Spinner size="inline" label={false} />
            </Show>
            Email me a reset link
          </Button>
        </form>
      </Show>

      <Show when={phase() === 'choose'}>
        <form class="grid gap-4" onSubmit={choosePassword} aria-label="Choose a new password">
          <FormField
            label="New password"
            controlId="new-password"
            error={newPasswordError() || undefined}
          >
            <Input
              name="new-password"
              type="password"
              autocomplete="new-password"
              minlength={8}
              required
              disabled={!interactiveReady() || pending()}
              size="lg"
            />
          </FormField>
          <FormField
            label="Type it again"
            controlId="confirm-password"
            error={confirmError() || undefined}
          >
            <Input
              name="confirm-password"
              type="password"
              autocomplete="new-password"
              minlength={8}
              required
              disabled={!interactiveReady() || pending()}
              size="lg"
            />
          </FormField>
          <Button type="submit" size="lg" disabled={!interactiveReady() || pending()}>
            <Show when={pending()}>
              <Spinner size="inline" label={false} />
            </Show>
            Change password
          </Button>
        </form>
      </Show>

      <p
        class={phase() === 'requested' || phase() === 'done' ? 'auth-introduction' : 'sr-only'}
        role="status"
        aria-atomic="true"
      >
        {phase() === 'requested' || phase() === 'done' ? notice() : ''}
      </p>

      <p class="text-center text-sm">
        <TextLink href={fromSettings() ? props.returnTo! : signInHref(props.returnTo)}>
          {phase() === 'done' ? 'Sign in' : fromSettings() ? 'Back' : 'Back to sign in'}
        </TextLink>
      </p>
    </div>
  )
}
