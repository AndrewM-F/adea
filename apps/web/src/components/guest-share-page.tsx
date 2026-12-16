// The page a guest link opens (adea#409): a read-only snapshot of the messages the owner chose, and
// when the owner allowed it, a box to suggest a reply the owner reviews. No sign-in, no workspace,
// no way to message anyone. The page asks again every minute while it shows, so a revoked or
// expired link stops showing.
import type { GuestLink } from '@adea-ai/api-client/guest-shares'
import { Button } from '@adea-ai/ui/components/ui/button'
import { Callout } from '@adea-ai/ui/components/ui/callout'
import { FormField } from '@adea-ai/ui/components/ui/field'
import { Spinner } from '@adea-ai/ui/components/ui/spinner'
import { Textarea } from '@adea-ai/ui/components/ui/textarea'
import { Heading, Text } from '@adea-ai/ui/components/ui/typography'
import { GUEST_FEEDBACK_MAX_TEXT } from '@adea-ai/api-client/guest-shares'
import { createSignal, For, Match, onCleanup, onSettled, Show, Switch } from 'solid-js'

import {
  type GuestOpened,
  guestBinding,
  openGuestShare,
  suggestToOwner,
  takeGuestLink,
} from '../lib/guest-share-open'

const RECHECK_MS = 60_000
const when = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' })

export function GuestSharePage() {
  const [state, setState] = createSignal<'loading' | 'open' | 'gone' | 'unreachable'>('loading')
  const [opened, setOpened] = createSignal<GuestOpened>()
  const [suggestion, setSuggestion] = createSignal('')
  const [sending, setSending] = createSignal(false)
  const [notice, setNotice] = createSignal('')
  let link: GuestLink | undefined
  let binding = ''

  const check = async () => {
    if (!link) return
    const outcome = await openGuestShare(link, binding)
    if (outcome.status === 'open') {
      setOpened(outcome.opened)
      setState('open')
      return
    }
    if (outcome.status === 'gone') setOpened(undefined)
    // A dropped connection keeps what is already shown until the next check.
    if (outcome.status === 'gone' || !opened()) setState(outcome.status)
  }

  onSettled(() => {
    link = takeGuestLink()
    if (!link) {
      setState('gone')
      return
    }
    try {
      binding = guestBinding(link.shareId)
    } catch {
      setState('unreachable')
      return
    }
    void check()
    const timer = window.setInterval(() => {
      if (document.visibilityState === 'visible' && state() !== 'gone') void check()
    }, RECHECK_MS)
    onCleanup(() => window.clearInterval(timer))
  })

  const send = async () => {
    if (!link || !suggestion().trim()) return
    setSending(true)
    const outcome = await suggestToOwner(link, binding, suggestion())
    setSending(false)
    if (outcome === 'sent') {
      setSuggestion('')
      setNotice('Sent. The person who shared this decides whether to use it.')
    } else if (outcome === 'too_many') {
      setNotice('Too many suggestions are waiting. Try again after they’ve been read.')
    } else if (outcome === 'gone') {
      setOpened(undefined)
      setState('gone')
    } else setNotice('Your suggestion could not be sent. Try again.')
  }

  return (
    <main class="auth-shell">
      <section class="auth-panel" aria-labelledby="guest-share-title">
        <Switch>
          <Match when={state() === 'loading'}>
            <Spinner label="Opening the shared conversation" />
          </Match>
          <Match when={state() === 'gone'}>
            <p class="auth-eyebrow">Shared from ADEA</p>
            <Heading as="h1" size="display" id="guest-share-title">
              This link isn’t available
            </Heading>
            <p class="auth-introduction" role="alert">
              It may have expired or been revoked, or it was opened in another browser. Ask the
              person who sent it for a new link.
            </p>
          </Match>
          <Match when={state() === 'unreachable'}>
            <p class="auth-eyebrow">Shared from ADEA</p>
            <Heading as="h1" size="display" id="guest-share-title">
              This link could not be checked
            </Heading>
            <p class="auth-introduction" role="alert">
              Check your connection, then reload the page.
            </p>
          </Match>
          <Match when={state() === 'open' ? opened() : undefined}>
            {(view) => (
              <div class="flex flex-col gap-4" data-guest-share-page="">
                <p class="auth-eyebrow">Shared from ADEA</p>
                <Heading as="h1" size="display" id="guest-share-title">
                  {view().snapshot.title}
                </Heading>
                <Text tone="muted">
                  {view().snapshot.sharedBy} shared these messages with you, read-only, until{' '}
                  {when.format(new Date(view().expiresAt))}. You can’t reply to the conversation.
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
                    <Show when={notice()}>
                      <Callout role="status">{notice()}</Callout>
                    </Show>
                  </div>
                </Show>
              </div>
            )}
          </Match>
        </Switch>
      </section>
    </main>
  )
}
