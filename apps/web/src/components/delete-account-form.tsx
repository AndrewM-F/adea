import { createSignal, onCleanup, onMount, Show } from 'solid-js'
import type * as AuthClient from '@adea-ai/auth/client'
import { Alert, AlertDescription } from '@adea-ai/ui/components/ui/alert'
import { Button } from '@adea-ai/ui/components/ui/button'
import { FormField } from '@adea-ai/ui/components/ui/field'
import { Input } from '@adea-ai/ui/components/ui/input'
import { TextLink } from '@adea-ai/ui/components/ui/text-link'

type AuthClientModule = typeof AuthClient

const LOAD_FAILURE_MESSAGE = 'Adea could not load this page. Check your connection and try again.'
const RATE_LIMIT_MESSAGE = 'Too many attempts. Wait a moment, then try again.'
const MISMATCH_MESSAGE = 'Type the email address of this account exactly as shown above.'
const SIGN_IN_HREF = `/auth/sign-in?returnTo=${encodeURIComponent('/auth/delete-account')}`

/** Fixed copy for each refusal code; provider messages are never shown. */
const REFUSALS: Readonly<Record<string, string>> = {
  owns_workspaces:
    'This account owns a workspace besides its personal one. Adea cannot hand a workspace over or delete it yet, so other people’s work there would be left without an owner. Nothing was changed.',
  personal_workspace_shared:
    'Other people are members of this account’s personal workspace. Remove them from it first. Nothing was changed.',
  invalid_password: 'That password is not right. Nothing was changed.',
  credential_account_not_found:
    'This account has no password yet. Use “Forgot your password?” on the sign-in page to set one, then come back. Nothing was changed.',
}

function loadDefaultAuthClient(): Promise<AuthClientModule> {
  return import('@adea-ai/auth/client')
}

/** Email addresses compare without surrounding space or letter case. */
function sameAddress(left: string, right: string): boolean {
  return left.trim().toLowerCase() === right.trim().toLowerCase()
}

function isRateLimit(code: string | null): boolean {
  return code === 'over_request_rate_limit' || code === 'too_many_requests'
}

/**
 * Self-service account deletion. It shows which account is signed in, asks for its password and
 * for its email typed out, and then deletes it. A refusal leaves everything as it was. Nothing on
 * the person's devices is touched: a signed-in desktop is signed out on its next check and keeps
 * working without an account.
 */
export function DeleteAccountForm(props: {
  /** Loads the auth client. Defaults to the deferred chunk; tests inject their own. */
  loadAuthClient?: () => Promise<AuthClientModule>
}) {
  const [phase, setPhase] = createSignal<'loading' | 'signed-out' | 'confirm' | 'done'>('loading')
  const [email, setEmail] = createSignal('')
  const [error, setError] = createSignal('')
  const [pending, setPending] = createSignal(false)
  const loadAuthClient = () => (props.loadAuthClient ?? loadDefaultAuthClient)()
  let isMounted = true
  onCleanup(() => (isMounted = false))
  onMount(() => {
    void (async () => {
      try {
        const auth = await loadAuthClient()
        const session = await auth.createAuthClientAdapter().getSession()
        if (!isMounted) return
        setEmail(session?.profile.email ?? '')
        setPhase(session ? 'confirm' : 'signed-out')
      } catch {
        if (!isMounted) return
        setError(LOAD_FAILURE_MESSAGE)
        setPhase('signed-out')
      }
    })()
  })

  async function submit(event: SubmitEvent & { currentTarget: HTMLFormElement }) {
    event.preventDefault()
    if (pending()) return
    const data = new FormData(event.currentTarget)
    const password = String(data.get('password') ?? '')
    const typed = String(data.get('confirm-email') ?? '')
    setError('')
    let auth: AuthClientModule | undefined
    try {
      auth = await loadAuthClient()
      if (email() && !sameAddress(typed, email())) {
        setError(MISMATCH_MESSAGE)
        return
      }
      setPending(true)
      await auth.createAuthClientAdapter().deleteAccount({ password })
      if (!isMounted) return
      setPhase('done')
    } catch (failure) {
      if (!isMounted) return
      if (!auth) {
        setError(LOAD_FAILURE_MESSAGE)
        return
      }
      const code = auth.authErrorCode(failure)
      if (code === 'unauthorized' || code === 'session_expired') setPhase('signed-out')
      else if (isRateLimit(code)) setError(RATE_LIMIT_MESSAGE)
      else
        setError(
          (code && REFUSALS[code]) ??
            'Adea could not delete the account right now. Nothing was changed. Try again in a moment.'
        )
    } finally {
      if (isMounted) setPending(false)
    }
  }

  return (
    <div class="mt-5 grid gap-4">
      <Show when={phase() === 'signed-out'}>
        <Show when={error()}>
          <Alert variant="destructive">
            <AlertDescription>{error()}</AlertDescription>
          </Alert>
        </Show>
        <p class="auth-introduction">Sign in to the account you want to delete first.</p>
        <p class="text-center text-sm">
          <TextLink href={SIGN_IN_HREF}>Sign in</TextLink>
        </p>
      </Show>

      <Show when={phase() === 'confirm'}>
        <form class="grid gap-4" onSubmit={submit} aria-label="Delete this account">
          <p class="auth-introduction">
            Signed in as <strong>{email()}</strong>.
          </p>
          <FormField label="Password" controlId="password">
            <Input
              name="password"
              type="password"
              autocomplete="current-password"
              required
              disabled={pending()}
              size="lg"
            />
          </FormField>
          <FormField label="Type the account email to confirm" controlId="confirm-email">
            <Input
              name="confirm-email"
              type="email"
              autocomplete="off"
              inputmode="email"
              required
              disabled={pending()}
              size="lg"
            />
          </FormField>
          <div role="alert" aria-live="assertive">
            <Show when={error()}>
              <Alert variant="destructive" role="presentation">
                <AlertDescription>{error()}</AlertDescription>
              </Alert>
            </Show>
          </div>
          <Button type="submit" size="lg" variant="destructive" disabled={pending()}>
            {pending() ? 'Deleting account…' : 'Delete account permanently'}
          </Button>
        </form>
        <p class="text-center text-sm">
          <TextLink href="/">Keep my account</TextLink>
        </p>
      </Show>

      <Show when={phase() === 'done'}>
        <p class="auth-introduction" role="status" aria-live="polite" aria-atomic="true">
          Your account is deleted and every place it was signed in is signed out. Desktop apps that
          used it keep working on their own computers without an account.
        </p>
        <p class="text-center text-sm">
          <TextLink href="/">Back to Adea</TextLink>
        </p>
      </Show>
    </div>
  )
}
