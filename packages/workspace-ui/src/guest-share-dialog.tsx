// Share a conversation with a guest (adea#409): the owner picks recent messages, sees exactly what
// the guest will see, picks how long the link lives and whether the guest may suggest a reply. The
// guest never joins the workspace, never sends to an agent and sees nothing but this snapshot. The
// same dialog lists the owner's links with when they were opened, revokes them, and shows the
// guest's suggestions, which become a draft only when the owner says so.
import type { AgentHqApiClient } from '@adea-ai/api-client'
import type { ApiGuestShare, GuestShareLifetime } from '@adea-ai/api-client/guest-shares'
import type { AgentSummary, OpenedMessage } from '@adea-ai/types'
import { pageAttended, visibleInterval } from '@adea-ai/state/visible-interval'
import { Button } from '@adea-ai/ui/components/ui/button'
import { Checkbox } from '@adea-ai/ui/components/ui/checkbox'
import { FormField } from '@adea-ai/ui/components/ui/field'
import { Input } from '@adea-ai/ui/components/ui/input'
import {
  ItemDescription,
  ItemGroup,
  ItemGroupEntry,
  ItemTitle,
} from '@adea-ai/ui/components/ui/item'
import { ModalDialog } from '@adea-ai/ui/components/ui/modal-dialog'
import { LoadingBar } from '@adea-ai/ui/components/ui/progress'
import { Spinner } from '@adea-ai/ui/components/ui/spinner'
import { StatusChip } from '@adea-ai/ui/components/ui/status-chip'
import { Switch as Toggle } from '@adea-ai/ui/components/ui/switch'
import { toast } from '@adea-ai/ui/components/ui/toast'
import { ToggleGroup, ToggleGroupItem } from '@adea-ai/ui/components/ui/toggle-group'
import { Text } from '@adea-ai/ui/components/ui/typography'
import { createMemo, createSignal, For, Match, onCleanup, onSettled, Show, Switch } from 'solid-js'

import {
  createGuestShare,
  decideGuestSuggestion,
  GUEST_SHARE_POLL_MS,
  GuestShareRefused,
  type GuestShareRefusal,
  guestSharesMayChange,
  guestSnapshot,
  guestSuggestionDraft,
  type GuestSuggestion,
  listGuestShares,
  readGuestSuggestions,
  revokeGuestShare,
} from './guest-share-model'
import {
  createGuestShareKeyStore,
  guestShareRowStatus,
  mergeGuestShareRows,
  projectShareableMessages,
  resolveShareableMessage,
  shareableMessageAuthor,
} from './guest-share-dialog-projection'
import { deviceDateFormat } from './device-date-format'

const LIFETIMES: readonly Readonly<{ value: GuestShareLifetime; label: string }>[] = [
  { value: '1h', label: '1 hour' },
  { value: '24h', label: '24 hours' },
  { value: '7d', label: '7 days' },
]
/** How many of the latest messages start chosen. */
const CHOSEN_AT_START = 10

/** What the owner can do when a link is refused for a reason that is theirs to act on. */
const REFUSALS: Readonly<Record<GuestShareRefusal, string>> = {
  too_large: 'These messages are too long for one link. Pick fewer or shorter messages.',
  too_many_here:
    'This conversation already has 5 live guest links. Revoke one before making another.',
  too_many_live: 'You have too many live guest links. Revoke one first.',
  too_many_recently: 'You’ve made a lot of guest links recently. Try again later.',
  account: 'Sign in to an ADEA account to share with a guest.',
  disabled: 'Guest links are turned off in this workspace.',
}

const when = deviceDateFormat('date-time', { dateStyle: 'medium', timeStyle: 'short' })

/** Timestamps are formatted once per dialog and time zone, not per row or redraw. */
function createDateLabels() {
  return createMemo(() => {
    const format = when()
    const labels = new Map<string, string>()
    return (iso: string) => {
      let label = labels.get(iso)
      if (label === undefined) {
        label = format.format(new Date(iso))
        if (labels.size >= 4096) labels.clear()
        labels.set(iso, label)
      }
      return label
    }
  })
}

export type GuestShareDialogProps = {
  client: Pick<AgentHqApiClient, 'relayJson'>
  workspaceId: string
  channelId: string
  title: string
  messages: readonly OpenedMessage[]
  agents: ReadonlyMap<string, AgentSummary>
  currentUserId?: string
  /** The web origin the guest opens the link on. */
  linkOrigin: string
  /** Puts a suggestion the owner chose into this conversation's composer, unsent. */
  onUseSuggestion: (text: string) => void
  onClose: () => void
}

export function GuestShareDialog(props: GuestShareDialogProps) {
  const keys = createGuestShareKeyStore()
  const dateLabels = createDateLabels()
  const [step, setStep] = createSignal<'list' | 'compose' | 'created'>('list')
  const [shares, setShares] = createSignal<readonly ApiGuestShare[] | 'off' | 'failed'>()
  const [busy, setBusy] = createSignal(false)
  const [link, setLink] = createSignal('')
  const [sharedBy, setSharedBy] = createSignal('')
  const [lifetime, setLifetime] = createSignal<GuestShareLifetime>('24h')
  const [allowFeedback, setAllowFeedback] = createSignal(false)
  const ownerLabel = createMemo(() => sharedBy().trim() || 'Me')
  const projected = createMemo(() =>
    projectShareableMessages(props.messages, props.agents, props.currentUserId)
  )
  const shareList = createMemo(() => {
    const current = shares()
    return Array.isArray(current) ? (current as readonly ApiGuestShare[]) : undefined
  })
  const [chosen, setChosen] = createSignal<ReadonlySet<string>>(new Set())
  const chosenMessages = createMemo(() => {
    const selected = chosen()
    return selected.size === 0 ? [] : projected().filter(({ id }) => selected.has(id))
  })

  let reading = false
  /**
   * Reads the owner's links. A read in the background (`again`) keeps the rows that did not change
   * and, when it fails, the list already shown: only the first read says the list failed.
   */
  const load = async (again = false) => {
    if (again && reading) return
    reading = true
    try {
      const read = await listGuestShares(props.client, props.workspaceId, props.channelId)
      if (read !== 'off') keys.prune(props.channelId, read)
      setShares((previous) => (read === 'off' ? read : mergeGuestShareRows(previous, read)))
    } catch {
      if (!again || !Array.isArray(shares())) setShares('failed')
    } finally {
      reading = false
    }
  }
  onSettled(() => {
    void load()
  })
  // A guest opens a link whenever they like: while the list shows a live link, it is read again
  // every few seconds and when the window comes back, so "Not opened yet" turns into when it was
  // first opened without closing the dialog (adea#454).
  const readAgain = () => {
    if (step() !== 'list' || busy() || !guestSharesMayChange(shares())) return
    if (!pageAttended()) return
    void load(true)
  }
  const stopPolling = visibleInterval(readAgain, GUEST_SHARE_POLL_MS)
  globalThis.addEventListener?.('focus', readAgain)
  onCleanup(() => {
    stopPolling()
    globalThis.removeEventListener?.('focus', readAgain)
  })

  const compose = () => {
    setChosen(
      new Set(
        projected()
          .slice(-CHOSEN_AT_START)
          .map(({ id }) => id)
      )
    )
    setStep('compose')
  }
  const toggle = (id: string) => {
    const next = new Set(chosen())
    if (next.has(id)) next.delete(id)
    else next.add(id)
    setChosen(next)
  }
  const create = async () => {
    const owner = sharedBy().trim()
    if (!chosenMessages().length || !owner) return
    setBusy(true)
    try {
      const created = await createGuestShare(props.client, {
        workspaceId: props.workspaceId,
        channelId: props.channelId,
        origin: props.linkOrigin,
        snapshot: guestSnapshot(
          props.title,
          owner,
          chosenMessages().map((message) => resolveShareableMessage(message, ownerLabel()))
        ),
        lifetime: lifetime(),
        allowFeedback: allowFeedback(),
        keys,
      })
      setLink(created.link)
      setStep('created')
      void load()
    } catch (error) {
      toast.error(
        error instanceof GuestShareRefused
          ? REFUSALS[error.reason]
          : 'The guest link could not be made. Try again.'
      )
    } finally {
      setBusy(false)
    }
  }
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(link())
      toast.success('Guest link copied', {
        description: 'Send it to one person. It opens in the first browser that uses it.',
      })
    } catch {
      toast.error('The link could not be copied.')
    }
  }
  const revoke = async (shareId: string) => {
    setBusy(true)
    try {
      await revokeGuestShare(props.client, props.workspaceId, shareId)
      toast.success('Guest link revoked', {
        description: 'It stops working now. Anything the guest already copied stays with them.',
      })
      await load()
    } catch {
      toast.error('The link could not be revoked. Try again.')
    } finally {
      setBusy(false)
    }
  }

  return (
    <ModalDialog
      open
      size="fit"
      title={
        step() === 'compose'
          ? 'Share with a guest'
          : step() === 'created'
            ? 'Guest link ready'
            : 'Guest links'
      }
      onClose={() => props.onClose()}
      footer={
        <div class="flex flex-wrap justify-end gap-2">
          <Switch>
            <Match when={step() === 'compose'}>
              <Button type="button" variant="ghost" onClick={() => setStep('list')}>
                Back
              </Button>
              <Button
                type="button"
                disabled={busy() || !chosenMessages().length || !sharedBy().trim()}
                onClick={() => void create()}
              >
                <Show when={busy()}>
                  <Spinner size="inline" label={false} />
                </Show>
                Make link
              </Button>
            </Match>
            <Match when={step() === 'created'}>
              <Button type="button" variant="ghost" onClick={() => setStep('list')}>
                Done
              </Button>
              <Button type="button" onClick={() => void copy()}>
                Copy link
              </Button>
            </Match>
            <Match when={step() === 'list'}>
              <Button type="button" variant="ghost" onClick={() => props.onClose()}>
                Close
              </Button>
              <Show when={shareList() !== undefined}>
                <Button type="button" disabled={!projected().length} onClick={compose}>
                  New guest link
                </Button>
              </Show>
            </Match>
          </Switch>
        </div>
      }
    >
      <Switch>
        <Match when={step() === 'compose'}>
          <div class="flex flex-col gap-4 text-sm" data-guest-share-compose="">
            <Text tone="muted">
              The guest sees only the messages you pick, as they are now. They can’t see the rest of
              this conversation, your workspace, files or machines, and can’t message anyone.
            </Text>
            <FormField label="Your name, as the guest sees it">
              <Input
                name="guest-share-shared-by"
                autocomplete="name"
                maxlength={120}
                value={sharedBy()}
                placeholder="For example: Sam"
                onInput={(event) => setSharedBy(event.currentTarget.value)}
              />
            </FormField>
            <div class="flex flex-col gap-2" role="group" aria-label="Messages to show">
              <Text variant="label">Messages to show</Text>
              <div class="flex max-h-64 flex-col gap-2 overflow-y-auto">
                <For each={projected()} keyed={(message) => message.id}>
                  {(message) => (
                    <Checkbox
                      checked={chosen().has(message().id)}
                      onChange={() => toggle(message().id)}
                      label={`${shareableMessageAuthor(message(), ownerLabel())} · ${dateLabels()(message().at)}`}
                      description={message().description}
                    />
                  )}
                </For>
              </div>
            </div>
            <div class="flex flex-wrap items-center gap-2">
              <Text variant="label">Link works for</Text>
              <ToggleGroup
                aria-label="How long the link works"
                value={lifetime()}
                onChange={(value: string | null) =>
                  value && setLifetime(value as GuestShareLifetime)
                }
              >
                <For each={LIFETIMES}>
                  {(option) => (
                    <ToggleGroupItem value={option.value} variant="outline" size="sm">
                      {option.label}
                    </ToggleGroupItem>
                  )}
                </For>
              </ToggleGroup>
            </div>
            <div class="flex items-center justify-between gap-3">
              <div class="flex flex-col">
                <Text variant="label">Let the guest suggest a reply</Text>
                <Text variant="caption" tone="muted">
                  Suggestions wait for you. Nothing reaches the conversation unless you use it.
                </Text>
              </div>
              <Toggle
                checked={allowFeedback()}
                onChange={(checked: boolean) => setAllowFeedback(checked)}
                aria-label="Let the guest suggest a reply"
                children={false}
              />
            </div>
            <div class="flex flex-col gap-2" data-guest-share-preview="">
              <Text variant="label">What the guest sees</Text>
              <div class="border-border flex max-h-64 flex-col gap-3 overflow-y-auto rounded-md border p-3">
                <Text variant="overline" as="p">
                  <span class="block truncate" title={props.title}>
                    {props.title}
                  </span>
                </Text>
                <Show
                  when={chosenMessages().length}
                  fallback={<Text tone="muted">Pick at least one message.</Text>}
                >
                  <For each={chosenMessages()} keyed={(message) => message.id}>
                    {(message) => (
                      <div class="flex flex-col gap-0.5">
                        <Text variant="label">
                          {shareableMessageAuthor(message(), ownerLabel())}
                        </Text>
                        <p class="whitespace-pre-wrap break-words">{message().text}</p>
                      </div>
                    )}
                  </For>
                </Show>
              </div>
            </div>
          </div>
        </Match>
        <Match when={step() === 'created'}>
          <div class="flex flex-col gap-3 text-sm" data-guest-share-created="">
            <Text>
              Copy the link now. ADEA can’t show it again: the relay keeps only a scrambled copy it
              can’t read.
            </Text>
            <Input
              // Shown once, and only here: the person who made it is taken to it.
              ref={(element) => queueMicrotask(() => element.focus())}
              readonly
              aria-label="Guest link"
              value={link()}
            />
            <Text tone="muted">
              The guest opens it with a click, and it then works in that browser only. Revoke it any
              time from Guest links. What the guest already read or copied can’t be taken back.
            </Text>
          </div>
        </Match>
        <Match when={step() === 'list'}>
          <Switch>
            <Match when={shares() === undefined}>
              <LoadingBar label="Loading guest links" />
            </Match>
            <Match when={shares() === 'off'}>
              <Text tone="muted">Guest links aren’t turned on for this ADEA.</Text>
            </Match>
            <Match when={shares() === 'failed'}>
              <Text tone="muted">Guest links could not be loaded. Close and try again.</Text>
            </Match>
            <Match when={shareList()}>
              {(list) => (
                <Show
                  when={list().length}
                  fallback={
                    <Text tone="muted">
                      No guest links yet. A guest link shows someone outside the workspace a few
                      messages you pick, read-only, for up to 7 days.
                    </Text>
                  }
                >
                  <ItemGroup>
                    <For each={list()} keyed={(share) => share.id}>
                      {(share) => (
                        <GuestShareRow
                          share={share()}
                          busy={busy()}
                          client={props.client}
                          workspaceId={props.workspaceId}
                          shareKey={keys.get(share().id)}
                          formatAt={dateLabels()}
                          onRevoke={() => void revoke(share().id)}
                          onUseSuggestion={(text) => {
                            props.onUseSuggestion(text)
                            props.onClose()
                          }}
                        />
                      )}
                    </For>
                  </ItemGroup>
                </Show>
              )}
            </Match>
          </Switch>
        </Match>
      </Switch>
    </ModalDialog>
  )
}

function GuestShareRow(props: {
  share: ApiGuestShare
  busy: boolean
  client: Pick<AgentHqApiClient, 'relayJson'>
  workspaceId: string
  shareKey: string | undefined
  formatAt: (iso: string) => string
  onRevoke: () => void
  onUseSuggestion: (text: string) => void
}) {
  const view = createMemo(() => {
    const share = props.share
    const { live, state } = guestShareRowStatus(share, Date.now())
    const format = props.formatAt
    let description = share.revokedAt
      ? `Revoked ${format(share.revokedAt)}`
      : `${live ? 'Works until' : 'Ended'} ${format(share.expiresAt)}`
    if (share.firstOpenedAt) description += ` · First opened ${format(share.firstOpenedAt)}`
    if (share.lastOpenedAt && share.openCount > 1)
      description += ` · Last opened ${format(share.lastOpenedAt)}`
    return {
      live,
      state,
      tone: live ? (share.firstOpenedAt ? 'success' : 'info') : 'neutral',
      title: `Made ${format(share.createdAt)}`,
      description,
    } as const
  })
  const [suggestions, setSuggestions] = createSignal<readonly GuestSuggestion[]>()
  const [failed, setFailed] = createSignal(false)
  const showSuggestions = async () => {
    setFailed(false)
    try {
      setSuggestions(
        await readGuestSuggestions(props.client, props.workspaceId, props.share.id, props.shareKey)
      )
    } catch {
      setFailed(true)
    }
  }
  const decide = async (suggestion: GuestSuggestion, decision: 'used' | 'dismissed') => {
    try {
      await decideGuestSuggestion(props.client, props.workspaceId, suggestion.id, decision)
      setSuggestions((list) => list?.filter(({ id }) => id !== suggestion.id))
      if (decision === 'used' && suggestion.text)
        props.onUseSuggestion(guestSuggestionDraft(suggestion.text))
    } catch {
      toast.error('That suggestion could not be updated. Try again.')
    }
  }
  return (
    <ItemGroupEntry variant="outline" data-guest-share-id={props.share.id}>
      <div class="flex min-w-0 items-start justify-between gap-3">
        <ItemTitle>{view().title}</ItemTitle>
        <StatusChip tone={view().tone} label={view().state} />
      </div>
      <ItemDescription clamp={false}>{view().description}</ItemDescription>
      <Show when={view().live}>
        <div class="flex flex-wrap items-center gap-2 pt-1.5">
          <Show when={props.share.allowFeedback && suggestions() === undefined}>
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => void showSuggestions()}
            >
              Suggestions
            </Button>
          </Show>
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={props.busy}
            onClick={() => props.onRevoke()}
          >
            Revoke
          </Button>
        </div>
      </Show>
      <Show when={view().live && failed()}>
        <Text variant="caption" tone="muted">
          Suggestions could not be loaded.
        </Text>
      </Show>
      <Show when={view().live ? suggestions() : undefined}>
        {(list) => (
          <div class="flex flex-col gap-2 pt-2">
            <Show
              when={list().length}
              fallback={
                <Text variant="caption" tone="muted">
                  No suggestions waiting.
                </Text>
              }
            >
              <For each={list()}>
                {(suggestion) => (
                  <div class="border-border flex flex-col gap-2 rounded-md border p-2">
                    <Show
                      when={suggestion.text}
                      fallback={
                        <Text variant="caption" tone="muted">
                          This suggestion can only be read on the device that made the link.
                        </Text>
                      }
                    >
                      {(text) => <p class="whitespace-pre-wrap break-words text-sm">{text()}</p>}
                    </Show>
                    <div class="flex justify-end gap-2">
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        onClick={() => void decide(suggestion, 'dismissed')}
                      >
                        Dismiss
                      </Button>
                      <Show when={suggestion.text}>
                        <Button
                          type="button"
                          size="sm"
                          onClick={() => void decide(suggestion, 'used')}
                        >
                          Use as draft
                        </Button>
                      </Show>
                    </div>
                  </div>
                )}
              </For>
            </Show>
          </div>
        )}
      </Show>
    </ItemGroupEntry>
  )
}
