import { createSignal, onCleanup, onSettled, Show } from 'solid-js'
import type * as AuthClient from '@adea-ai/auth/client'
import { createNoticeToast } from '@adea-ai/app-ui/lib/notify'
import { Spinner } from '@adea-ai/ui/components/ui/spinner'
import { Button } from '@adea-ai/ui/components/ui/button'
import { FormField } from '@adea-ai/ui/components/ui/field'
import { Input } from '@adea-ai/ui/components/ui/input'
import { TextLink } from '@adea-ai/ui/components/ui/text-link'

import { clearOctyAccount } from '../lib/clear-octy-account'
import { keepFocus } from '../lib/form-focus'

type AuthClientModule = typeof AuthClient

const LOAD_FAILURE_MESSAGE = 'Couldn’t load. Check your connection.'
const RATE_LIMIT_MESSAGE = 'Too many attempts. Wait a moment, then try again.'
const MISMATCH_MESSAGE = 'Type the email exactly as shown.'
const SIGN_IN_HREF = `/auth/sign-in?returnTo=${encodeURIComponent('/auth/delete-account')}`

/** Fixed copy for each refusal code; provider messages are never shown. */
const REFUSALS: Readonly<Record<string, string>> = {
  owns_workspaces: 'You own another workspace. Nothing was changed.',
  personal_workspace_shared:
    'Remove other members from your personal workspace first. Nothing was changed.',
  invalid_password: 'That password is not right. Nothing was changed.',
  credential_account_not_found:
    'No password yet. Use “Forgot your password?” first. Nothing was changed.',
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
  const [phase, setPhase] = createSignal<
    'loading' | 'unavailable' | 'signed-out' | 'confirm' | 'done'
  >('loading')
  const [email, setEmail] = createSignal('')
  const [error, setError] = createSignal('')
  const [mismatch, setMismatch] = createSignal('')
  const [pending, setPending] = createSignal(false)
  const loadAuthClient = () => (props.loadAuthClient ?? loadDefaultAuthClient)()
  createNoticeToast(error, { key: 'delete-account-error' })
  let isMounted = true
  onCleanup(() => (isMounted = false))
  onSettled(() => void readAccount())

  async function readAccount() {
    setError('')
    setPhase('loading')
    try {
      const auth = await loadAuthClient()
      const session = await auth.createAuthClientAdapter().readSession()
      if (!isMounted) return
      setEmail(session?.profile.email ?? '')
      setPhase(session ? 'confirm' : 'signed-out')
    } catch {
      if (!isMounted) return
      setError(LOAD_FAILURE_MESSAGE)
      setPhase('unavailable')
    }
  }

  async function submit(event: SubmitEvent & { currentTarget: HTMLFormElement }) {
    event.preventDefault()
    if (pending()) return
    const data = new FormData(event.currentTarget)
    const password = String(data.get('password') ?? '')
    const typed = String(data.get('confirm-email') ?? '')
    setError('')
    setMismatch('')
    const restoreFocus = keepFocus()
    setPending(true)
    let auth: AuthClientModule | undefined
    try {
      auth = await loadAuthClient()
      if (email() && !sameAddress(typed, email())) {
        setMismatch(MISMATCH_MESSAGE)
        return
      }
      await auth.createAuthClientAdapter().deleteAccount({ password })
      await clearOctyAccount()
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
            'ADEA could not delete the account right now. Nothing was changed. Try again in a moment.'
        )
    } finally {
      if (isMounted) {
        setPending(false)
        restoreFocus()
      }
    }
  }

  return (
    <div class="mt-5 grid grid-cols-1 gap-4">
      <Show when={phase() === 'unavailable'}>
        <Button type="button" size="lg" variant="outline" onClick={() => void readAccount()}>
          Try again
        </Button>
      </Show>

      <Show when={phase() === 'signed-out'}>
        <p class="auth-introduction">Sign in to the account you want to delete first.</p>
        <p class="text-center text-sm">
          <TextLink href={SIGN_IN_HREF}>Sign in</TextLink>
        </p>
      </Show>

      <Show when={phase() === 'confirm'}>
        <form class="grid grid-cols-1 gap-4" onSubmit={submit} aria-label="Delete this account">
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
          <FormField
            label="Type the account email to confirm"
            controlId="confirm-email"
            error={mismatch() || undefined}
          >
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
          <Button type="submit" size="lg" variant="destructive" disabled={pending()}>
            <Show when={pending()}>
              <Spinner size="inline" label={false} />
            </Show>
            <span class="truncate">Delete account permanently</span>
          </Button>
        </form>
        <p class="text-center text-sm">
          <TextLink href="/">Keep my account</TextLink>
        </p>
      </Show>

      <p
        class={phase() === 'done' ? 'auth-introduction' : 'sr-only'}
        role="status"
        aria-atomic="true"
      >
        {phase() === 'done' ? 'Account deleted. Desktop apps keep working offline.' : ''}
      </p>
      <Show when={phase() === 'done'}>
        <p class="text-center text-sm">
          <TextLink href="/">Back to ADEA</TextLink>
        </p>
      </Show>
    </div>
  )
}
