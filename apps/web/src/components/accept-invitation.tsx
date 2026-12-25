import {
  ApiClientError,
  createApiClient,
  type ApiWorkspaceInvitationPreviewResponse,
} from '@adea-ai/api-client'
import { useAcceptWorkspaceInvitationMutation } from '@adea-ai/data'
import { Button } from '@adea-ai/ui/components/ui/button'
import { Spinner } from '@adea-ai/ui/components/ui/spinner'
import { TextLink } from '@adea-ai/ui/components/ui/text-link'
import { Heading } from '@adea-ai/ui/components/ui/typography'
import { createSignal, Match, onSettled, Show, Switch } from 'solid-js'

import { createAnswerFocus } from '../lib/pending-focus'
import { readSignedIn } from '../lib/offline/session'
import { openNewLinks } from '../lib/open-new-link'
import { describeInvitationContext, invitationRoleLabel } from '../lib/workspace-invitation-preview'

type AcceptStatus =
  | 'loading'
  | 'ready'
  | 'accepting'
  | 'sign-in'
  /** Signed in with an account that early access does not include. */
  | 'no-access'
  | 'invalid'
  /** Nothing to check: this tab never had the link, as when a verification email opens its own. */
  | 'no-link'
  | 'unavailable'
  | 'joined'

/** Session-scoped hand-off so the token survives a sign-in round trip in this tab. */
const PENDING_INVITATION_KEY = 'adea:pending-workspace-invitation'
const TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/

function readPending(): string | null {
  try {
    return window.sessionStorage.getItem(PENDING_INVITATION_KEY)
  } catch {
    return null
  }
}

function writePending(token: string | null) {
  try {
    if (token) window.sessionStorage.setItem(PENDING_INVITATION_KEY, token)
    else window.sessionStorage.removeItem(PENDING_INVITATION_KEY)
  } catch {
    // Storage disabled: the link still works when opened after signing in.
  }
}

/**
 * Accepts a workspace invitation link (`/invite#token=…`). The token lives in
 * the fragment, so it never reaches the server in a URL; it is read once,
 * removed from the address bar, and sent only in request bodies. The page
 * first previews the invitation, so the invitee sees the workspace, its owner,
 * its audience and their role before joining; the preview has the acceptance
 * gates, so a guest is sent to sign in before they are shown anything.
 * Signing in uses the normal sign-in page and returns here. Render it inside a
 * query provider: accepting goes through the shared sharing mutation, which
 * refreshes the workspace list.
 */
export function AcceptInvitation() {
  const client = createApiClient()
  const acceptInvitation = useAcceptWorkspaceInvitationMutation(client)
  let token: string | null = null
  const [status, setStatus] = createSignal<AcceptStatus>('loading')
  const [preview, setPreview] = createSignal<ApiWorkspaceInvitationPreviewResponse>()

  const titleRef = createAnswerFocus(() =>
    status() === 'loading' || status() === 'accepting' ? undefined : status()
  )
  /** Only the server's own refusal ends an invitation; a failure to reach it leaves the link good. */
  async function showFailure(error: unknown) {
    if (!(error instanceof ApiClientError) || error.status >= 500) return setStatus('unavailable')
    // An account without access is refused like nobody at all; signing in as it again changes nothing.
    if (error.status === 401) return setStatus((await readSignedIn()) ? 'no-access' : 'sign-in')
    writePending(null)
    setStatus('invalid')
  }

  async function loadPreview() {
    if (!token) return
    setStatus('loading')
    try {
      setPreview(await client.previewWorkspaceInvitation(token))
      setStatus('ready')
    } catch (error) {
      await showFailure(error)
    }
  }

  async function accept() {
    if (!token) return
    setStatus('accepting')
    try {
      const result = await acceptInvitation.mutateAsync(token)
      writePending(null)
      setStatus('joined')
      window.location.assign(`/?workspace=${encodeURIComponent(result.workspaceId)}`)
    } catch (error) {
      await showFailure(error)
    }
  }

  onSettled(openNewLinks)
  onSettled(() => {
    const fragment =
      (window as { __ADEA_INITIAL_HASH__?: string }).__ADEA_INITIAL_HASH__ ?? window.location.hash
    const fromLink = new URLSearchParams(fragment.startsWith('#') ? fragment.slice(1) : '').get(
      'token'
    )
    window.history.replaceState(null, '', window.location.pathname)
    token = fromLink && TOKEN_PATTERN.test(fromLink) ? fromLink : readPending()
    if (!token || !TOKEN_PATTERN.test(token)) {
      setStatus(fromLink ? 'invalid' : 'no-link')
      return
    }
    writePending(token)
    void loadPreview()
  })

  return (
    <Switch>
      <Match when={status() === 'no-link'}>
        <p class="auth-eyebrow">ADEA workspace</p>
        <Heading as="h1" size="display" data-auth-title id="accept-invitation-title">
          Open your invitation link again
        </Heading>
        <p class="auth-introduction">Use the link you were sent to join the workspace.</p>
        <TextLink href="/">Open ADEA</TextLink>
      </Match>
      <Match when={status() === 'invalid'}>
        <p class="auth-eyebrow">ADEA workspace</p>
        <Heading
          as="h1"
          size="display"
          data-auth-title
          id="accept-invitation-title"
          tabindex={-1}
          ref={titleRef}
        >
          This invitation can’t be used
        </Heading>
        <p class="auth-introduction">
          It may be expired, used, or sent to another email. Ask for a new link.
        </p>
        <TextLink href="/">Open ADEA</TextLink>
      </Match>
      <Match when={status() === 'unavailable'}>
        <p class="auth-eyebrow">ADEA workspace</p>
        <Heading
          as="h1"
          size="display"
          data-auth-title
          id="accept-invitation-title"
          tabindex={-1}
          ref={titleRef}
        >
          This invitation could not be checked
        </Heading>
        <p class="auth-introduction">Couldn't reach the invitation. Try again.</p>
        <Button type="button" onClick={() => void loadPreview()}>
          Try again
        </Button>
      </Match>
      <Match when={status() === 'sign-in'}>
        <p class="auth-eyebrow">ADEA workspace</p>
        <Heading
          as="h1"
          size="display"
          data-auth-title
          id="accept-invitation-title"
          tabindex={-1}
          ref={titleRef}
        >
          Sign in to join
        </Heading>
        <p class="auth-introduction" role="status">
          Sign in with the invited email to accept.
        </p>
        <TextLink href={`/auth/sign-in?returnTo=${encodeURIComponent('/invite')}`}>
          Sign in
        </TextLink>
      </Match>
      <Match when={status() === 'no-access'}>
        <p class="auth-eyebrow">ADEA workspace</p>
        <Heading
          as="h1"
          size="display"
          data-auth-title
          id="accept-invitation-title"
          tabindex={-1}
          ref={titleRef}
        >
          ADEA is in early access
        </Heading>
        <p class="auth-introduction" role="status">
          This account doesn’t have access yet.
        </p>
        <TextLink href={`/auth/sign-in?returnTo=${encodeURIComponent('/invite')}`}>
          Sign in with another account
        </TextLink>
      </Match>
      <Match when={status() === 'joined'}>
        <p class="auth-eyebrow">ADEA workspace</p>
        <Heading
          as="h1"
          size="display"
          data-auth-title
          id="accept-invitation-title"
          tabindex={-1}
          ref={titleRef}
        >
          {preview()?.alreadyMember ? 'Opening the workspace' : 'You’ve joined the workspace'}
        </Heading>
        <p class="auth-introduction" aria-live="polite">
          <Spinner size="inline" label="Opening the workspace" />
        </p>
      </Match>
      <Match when={status() === 'loading' || status() === 'ready' || status() === 'accepting'}>
        <p class="auth-eyebrow">ADEA workspace</p>
        <Show
          when={preview()}
          fallback={
            <>
              <Heading
                as="h1"
                size="display"
                data-auth-title
                id="accept-invitation-title"
                tabindex={-1}
                ref={titleRef}
              >
                You’ve been invited to a workspace
              </Heading>
              <p class="auth-introduction">
                <Spinner size="inline" label="Checking the invitation" />
              </p>
            </>
          }
        >
          {(shown) => (
            <>
              <Heading
                as="h1"
                size="display"
                data-auth-title
                id="accept-invitation-title"
                tabindex={-1}
                ref={titleRef}
              >
                You’ve been invited to {shown().workspaceName}
              </Heading>
              <p class="auth-introduction" data-testid="invitation-context">
                {describeInvitationContext(shown())}
              </p>
              <p class="auth-introduction" data-testid="invitation-effect">
                <Show
                  when={shown().alreadyMember}
                  fallback={
                    <>
                      Accepting adds you as {invitationRoleLabel(shown().role)}. The workspace’s
                      members will see you in its member list.
                    </>
                  }
                >
                  You’re already {invitationRoleLabel(shown().role)} of this workspace. Accepting
                  doesn’t change your role; it only opens the workspace.
                </Show>
              </p>
            </>
          )}
        </Show>
        <Button
          type="button"
          disabled={status() !== 'ready'}
          aria-busy={status() === 'accepting' ? 'true' : 'false'}
          onClick={() => void accept()}
        >
          <Show when={status() === 'accepting'}>
            <Spinner size="inline" label={false} />
          </Show>
          {preview()?.alreadyMember ? 'Open workspace' : 'Accept invitation'}
        </Button>
      </Match>
    </Switch>
  )
}
