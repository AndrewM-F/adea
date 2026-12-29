// The page a guest link opens (adea#409): a read-only snapshot of the messages the owner chose, and
// when the owner allowed it, a box to suggest a reply the owner reviews. No sign-in, no workspace,
// no way to message anyone. A browser that never opened the link asks first, so a link scanner that
// loads the page binds nothing; one that did opens straight away. The page asks again every minute
// while it shows, so a revoked or expired link stops showing.
import { deviceDateFormat } from '@adea-ai/workspace-ui/device-date-format'
import type { GuestLink } from '@adea-ai/api-client/guest-shares'
import { Button } from '@adea-ai/ui/components/ui/button'
import { notifyError, notifySuccess, notifyWarning } from '@adea-ai/app-ui/lib/notify'
import { FormField } from '@adea-ai/ui/components/ui/field'
import { LoadingBar } from '@adea-ai/ui/components/ui/progress'
import { Spinner } from '@adea-ai/ui/components/ui/spinner'
import { Textarea } from '@adea-ai/ui/components/ui/textarea'
import { Heading, Text } from '@adea-ai/ui/components/ui/typography'
import { GUEST_FEEDBACK_MAX_TEXT } from '@adea-ai/api-client/guest-shares'
import { createEffect, createSignal, flush, For, Match, onSettled, Show, Switch } from 'solid-js'

import {
  forgetGuestLink,
  type GuestOpened,
  guestBinding,
  keptGuestBinding,
  openGuestShare,
  suggestToOwner,
  takeGuestLink,
} from '../lib/guest-share-open'
import { createAnswerFocus } from '../lib/pending-focus'
import { openNewLinks } from '../lib/open-new-link'
import { PageToaster } from './page-toaster'

const RECHECK_MS = 60_000
const when = deviceDateFormat('date-time', { dateStyle: 'medium', timeStyle: 'short' })

export function GuestSharePage() {
  const [state, setState] = createSignal<'loading' | 'ask' | 'open' | 'gone' | 'unreachable'>(
    'loading'
  )
  const [opened, setOpened] = createSignal<GuestOpened>()
  const [suggestion, setSuggestion] = createSignal('')
  const [sending, setSending] = createSignal(false)
  const titleRef = createAnswerFocus(() => (state() === 'loading' ? undefined : state()))
  let suggestionBox: HTMLTextAreaElement | undefined
  let link: GuestLink | undefined
  let binding = ''

  const check = async (recheck: boolean) => {
    if (!link) return
    const outcome = await openGuestShare(link, binding, fetch, { recheck })
    if (outcome.status === 'open') {
      setOpened(outcome.opened)
      setState('open')
      return
    }
    if (outcome.status === 'gone') {
      setOpened(undefined)
      forgetGuestLink(link.shareId)
    }
    // A dropped connection keeps what is already shown until the next check.
    if (outcome.status === 'gone' || !opened()) setState(outcome.status)
  }

  /** The first open binds the link to this browser, so it waits for the guest's own click. */
  const openHere = async () => {
    if (!link) return
    try {
      binding = guestBinding(link.shareId)
    } catch {
      setState('unreachable')
      return
    }
    setState('loading')
    await check(false)
  }

  onSettled(openNewLinks)
  onSettled(() => {
    link = takeGuestLink()
    if (!link) {
      setState('gone')
      return
    }
    let kept: string | undefined
    try {
      kept = keptGuestBinding(link.shareId)
    } catch {
      setState('unreachable')
      return
    }
    if (!kept) {
      setState('ask')
      return
    }
    binding = kept
    void check(false)
  })
  createEffect(
    () => state() === 'open',
    (open) => {
      if (!open) return
      // Not `visibleInterval`: a conversation left on screen must still go once its link is revoked
      // or expires, also when nobody has touched the page for a while.
      const timer = setInterval(() => {
        if (document.visibilityState === 'visible') void check(true)
      }, RECHECK_MS)
      return () => clearInterval(timer)
    }
  )

  const send = async () => {
    if (!link || !suggestion().trim()) return
    setSending(true)
    const outcome = await suggestToOwner(link, binding, suggestion())
    setSending(false)
    // The box and its button were off while it was sent, which took focus from whichever held it.
    flush()
    if (!document.activeElement || document.activeElement === document.body) suggestionBox?.focus()
    if (outcome === 'sent') {
      setSuggestion('')
      notifySuccess('Sent. The person who shared this decides whether to use it.', {
        key: 'guest-suggestion',
      })
    } else if (outcome === 'too_many') {
      notifyWarning('Too many suggestions are waiting. Try again after they’ve been read.', {
        key: 'guest-suggestion',
      })
    } else if (outcome === 'gone') {
      setOpened(undefined)
      forgetGuestLink(link.shareId)
      setState('gone')
    } else notifyError('Your suggestion could not be sent. Try again.', { key: 'guest-suggestion' })
  }

  return (
    <Show
      when={state() !== 'loading'}
      fallback={
        // As when a workspace opens: a loading bar on an empty frame, not an empty panel.
        <main class="auth-shell auth-shell--opening" aria-busy="true">
          <LoadingBar label="Opening the shared conversation" />
        </main>
      }
    >
      <main class="auth-shell">
        <section class="auth-panel" aria-labelledby="guest-share-title">
          <Switch>
            <Match when={state() === 'ask'}>
              <p class="auth-eyebrow">Shared from ADEA</p>
              <Heading as="h1" size="display" id="guest-share-title" tabindex={-1} ref={titleRef}>
                A conversation was shared with you
              </Heading>
              <p class="auth-introduction">
                It opens read-only, in this browser only. Once it’s open here, the link won’t open
                anywhere else.
              </p>
              <Button type="button" onClick={() => void openHere()}>
                Open shared conversation
              </Button>
            </Match>
            <Match when={state() === 'gone'}>
              <p class="auth-eyebrow">Shared from ADEA</p>
              <Heading as="h1" size="display" id="guest-share-title" tabindex={-1} ref={titleRef}>
                This link isn’t available
              </Heading>
              <p class="auth-introduction">
                It may have expired or been revoked, or it was opened in another browser. Ask the
                person who sent it for a new link.
              </p>
            </Match>
            <Match when={state() === 'unreachable'}>
              <p class="auth-eyebrow">Shared from ADEA</p>
              <Heading as="h1" size="display" id="guest-share-title" tabindex={-1} ref={titleRef}>
                This link could not be checked
              </Heading>
              <p class="auth-introduction">Check your connection, then reload the page.</p>
            </Match>
            <Match when={state() === 'open' ? opened() : undefined}>
              {(view) => (
                <div class="flex flex-col gap-4" data-guest-share-page="">
                  <p class="auth-eyebrow">Shared from ADEA</p>
                  <Heading
                    as="h1"
                    size="display"
                    id="guest-share-title"
                    tabindex={-1}
                    ref={titleRef}
                  >
                    <span class="block truncate" title={view().snapshot.title}>
                      {view().snapshot.title}
                    </span>
                  </Heading>
                  <Text tone="muted">
                    {view().snapshot.sharedBy} shared these messages with you, read-only, until{' '}
                    {when().format(new Date(view().expiresAt))}. You can’t reply to the
                    conversation.
                  </Text>
                  <ol class="flex flex-col gap-4" aria-label="Shared messages">
                    <For each={view().snapshot.messages}>
                      {(message) => (
                        <li class="flex flex-col gap-1">
                          <Text variant="label">
                            {message.author}
                            <Show when={message.role === 'agent'}> (agent)</Show>
                          </Text>
                          <p class="whitespace-pre-wrap break-words">{message.text}</p>
                        </li>
                      )}
                    </For>
                  </ol>
                  <Show when={view().allowFeedback}>
                    <div class="flex flex-col gap-2">
                      <FormField
                        label="Suggest a reply"
                        hint="Only the person who shared this sees it, and nothing is sent unless they choose to."
                      >
                        <Textarea
                          ref={(element: HTMLTextAreaElement) => (suggestionBox = element)}
                          name="guest-suggestion"
                          rows={4}
                          maxlength={GUEST_FEEDBACK_MAX_TEXT}
                          value={suggestion()}
                          disabled={sending()}
                          onInput={(event) => setSuggestion(event.currentTarget.value)}
                        />
                      </FormField>
                      <div class="flex justify-end">
                        <Button
                          type="button"
                          disabled={sending() || !suggestion().trim()}
                          onClick={() => void send()}
                        >
                          <Show when={sending()}>
                            <Spinner size="inline" label={false} />
                          </Show>
                          Send suggestion
                        </Button>
                      </div>
                    </div>
                  </Show>
                </div>
              )}
            </Match>
          </Switch>
        </section>
        <PageToaster />
      </main>
    </Show>
  )
}
