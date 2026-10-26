import { createSignal, onMount, Show } from 'solid-js'
import type * as AuthClient from '@adea-ai/auth/client'
import { Alert, AlertDescription } from '@adea-ai/ui/components/ui/alert'
import { Button } from '@adea-ai/ui/components/ui/button'
import { FormField } from '@adea-ai/ui/components/ui/field'
import { Input } from '@adea-ai/ui/components/ui/input'
import { ToggleGroup, ToggleGroupItem } from '@adea-ai/ui/components/ui/toggle-group'
import { Heading } from '@adea-ai/ui/components/ui/typography'

type AuthMode = 'sign-in' | 'sign-up'
type AuthView = 'form' | 'check-email'

const LOAD_FAILURE_MESSAGE = 'Adea could not load sign-in. Check your connection and try again.'
const CHECK_EMAIL_MESSAGE =
  'Check your inbox for a verification link to continue. If you don’t see it, check your spam folder.'

/**
 * Maps a provider failure to copy the person can act on. The provider's own
 * message is never shown, so unknown causes fall back to a generic line.
 * @param code normalized provider error code, when one is available
 * @param mode the form mode that failed
 */
function messageForFailure(code: string | null, mode: AuthMode): string {
  switch (code) {
    case 'invalid_credentials':
      return mode === 'sign-up'
        ? 'That email is already registered. Sign in instead, or use a different address.'
        : 'That email and password combination did not match. Check both and try again.'
    case 'user_already_exists':
    case 'user_already_exists_use_another_email':
    case 'email_exists':
      return 'An account already exists for that email. Sign in instead.'
    case 'weak_password':
      return 'Choose a longer password. Adea requires at least eight characters.'
    case 'email_address_invalid':
      return 'That email address does not look valid. Check it and try again.'
    case 'over_request_rate_limit':
      return 'Too many attempts. Wait a moment, then try again.'
    case 'session_expired':
    case 'session_not_found':
      return 'Your sign-in session expired before it finished. Try again.'
    case 'validation_failed':
      // The provider's "already registered" code is normalized to this one, so
      // name the likely cause without asserting it.
      return mode === 'sign-up'
        ? 'Check the details and try again. If that email is already registered, sign in instead.'
        : 'Check the details and try again.'
    default:
      return mode === 'sign-up'
        ? 'Adea could not create that account. Check the details or sign in instead.'
        : 'Adea could not sign you in. Check your email and password, then try again.'
  }
}

type AuthClientModule = typeof AuthClient

function loadDefaultAuthClient(): Promise<AuthClientModule> {
  return import('@adea-ai/auth/client')
}

export function SignInForm(props: {
  returnTo: string
  /** Loads the auth client. Defaults to the deferred chunk; tests inject their own. */
  loadAuthClient?: () => Promise<AuthClientModule>
}) {
  const [mode, setMode] = createSignal<AuthMode>('sign-in')
  const [view, setView] = createSignal<AuthView>('form')
  const [error, setError] = createSignal('')
  const [pending, setPending] = createSignal(false)
  const [displayName, setDisplayName] = createSignal('')
  const [emailValue, setEmailValue] = createSignal('')
  const loadAuthClient = () => (props.loadAuthClient ?? loadDefaultAuthClient)()
  let emailInput: HTMLInputElement | undefined
  let checkEmailTitle: HTMLHeadingElement | undefined

  // The auth client is a deferred chunk (it stays out of the workspace boot
  // graph on purpose); warm it at form mount so submit doesn't pay the import.
  // A failed warm-up is not reported here: submit loads the client again and
  // shows the load message if it still fails.
  onMount(() => {
    loadAuthClient().catch(() => undefined)
  })

  async function submit(event: SubmitEvent & { currentTarget: HTMLFormElement }) {
    event.preventDefault()
    // Read the fields before pending is set: the inputs are disabled while
    // pending, and disabled controls are left out of FormData.
    const data = new FormData(event.currentTarget)
    const currentMode = mode()
    const name = String(data.get('name') ?? '').trim()
    const rawEmail = String(data.get('email') ?? '')
    const password = String(data.get('password') ?? '')
    setError('')
    setPending(true)

    // Every step runs inside the try so any failure releases pending with a
    // message. The client import is inside it too: the chunk can fail to load
    // on a stale deploy or a dropped connection. Normalizing the email before
    // the request matters: invisible Unicode (non-breaking or zero-width spaces
    // from copy-paste) reads as a valid address but the provider rejects it.
    let auth: typeof AuthClient | undefined
    try {
      auth = await loadAuthClient()
      const email = auth.normalizeEmail(rawEmail)
      setDisplayName(name)
      setEmailValue(email)
      const authentication = auth.createAuthClientAdapter()
      if (currentMode === 'sign-up') {
        await authentication.signUp({ email, name, password })
      } else {
        await authentication.signIn({ email, password })
      }
      window.location.assign(props.returnTo)
    } catch (failure) {
      const code = auth?.authErrorCode(failure) ?? null
      if (code === 'email_not_confirmed' || code === 'email_not_verified') {
        // Better Auth returns a token-less response for verification-pending
        // signups and synthetic duplicate signups. Keep the same generic
        // message for both, and never claim that the transport delivered mail.
        setView('check-email')
        queueMicrotask(() => checkEmailTitle?.focus())
      } else {
        setError(auth ? messageForFailure(code, currentMode) : LOAD_FAILURE_MESSAGE)
      }
      setPending(false)
    }
  }

  function changeMode(nextMode: AuthMode) {
    setMode(nextMode)
    setError('')
  }

  function returnToForm(nextMode = mode()) {
    setMode(nextMode)
    setError('')
    setView('form')
    queueMicrotask(() => emailInput?.focus())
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

            <form class="mt-5 grid gap-4" onSubmit={submit}>
              <Show when={mode() === 'sign-up'}>
                <FormField label="Display name" controlId="name">
                  <Input
                    name="name"
                    autocomplete="name"
                    required
                    disabled={pending()}
                    size="lg"
                    value={displayName()}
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
                  disabled={pending()}
                  size="lg"
                  value={emailValue()}
                />
              </FormField>

              <FormField label="Password" controlId="password">
                <Input
                  name="password"
                  type="password"
                  autocomplete={mode() === 'sign-up' ? 'new-password' : 'current-password'}
                  minLength={8}
                  required
                  disabled={pending()}
                  size="lg"
                />
              </FormField>

              <div role="status" aria-live="polite">
                <Show when={error()}>
                  <Alert variant="destructive" role="presentation">
                    <AlertDescription>{error()}</AlertDescription>
                  </Alert>
                </Show>
              </div>

              <Button type="submit" size="lg" disabled={pending()}>
                {pending()
                  ? mode() === 'sign-up'
                    ? 'Creating account…'
                    : 'Signing in…'
                  : mode() === 'sign-up'
                    ? 'Create account and continue'
                    : 'Sign in and continue'}
              </Button>
            </form>
          </>
        }
      >
        <section class="mt-5 grid gap-4" aria-labelledby="check-email-title">
          <Heading
            as="h2"
            size="subsection"
            id="check-email-title"
            tabIndex={-1}
            ref={(element) => (checkEmailTitle = element)}
          >
            Check your email
          </Heading>
          <p class="auth-introduction" role="status" aria-live="polite" aria-atomic="true">
            {CHECK_EMAIL_MESSAGE}
          </p>
          <div class="grid gap-2 sm:grid-cols-2">
            <Button type="button" onClick={() => returnToForm()}>
              Edit email
            </Button>
            <Button type="button" variant="outline" onClick={() => returnToForm('sign-in')}>
              Return to sign in
            </Button>
          </div>
        </section>
      </Show>
    </>
  )
}
