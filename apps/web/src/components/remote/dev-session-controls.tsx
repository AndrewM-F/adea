// The control half of a remote Dev session (adea#407): its harness's permission prompts, its
// follow-up queue, and starting a new session. Each is the machine's own operation, sent sealed to
// it and checked there against this browser's grant, the session's generation and, for answers
// and follow-ups, the prompt's digest and the queue's version. Nothing is retried on its own.
import { createSignal, For, onCleanup, onSettled, Show } from 'solid-js'
import { Button } from '@adea-ai/ui/components/ui/button'
import { Callout } from '@adea-ai/ui/components/ui/callout'
import { FormField } from '@adea-ai/ui/components/ui/field'
import {
  ItemDescription,
  ItemGroup,
  ItemGroupEntry,
  ItemTitle,
} from '@adea-ai/ui/components/ui/item'
import { ModalDialog } from '@adea-ai/ui/components/ui/modal-dialog'
import { NativeSelect } from '@adea-ai/ui/components/ui/native-select'
import { Spinner } from '@adea-ai/ui/components/ui/spinner'
import { Textarea } from '@adea-ai/ui/components/ui/textarea'
import { FOLLOW_UP_TEXT_MAX_BYTES } from '@adea-ai/types/dev-runtime-follow-ups'
import type { FollowUpQueueSnapshot } from '@adea-ai/types/dev-runtime-follow-ups'

import {
  answerRemoteApproval,
  deliverRemoteFollowUp,
  queueRemoteFollowUp,
  readRemoteApprovals,
  readRemoteCheckouts,
  readRemoteFollowUps,
  removeRemoteFollowUp,
  RemoteDevError,
  startRemoteSession,
  type RemoteDevApproval,
  type RemoteDevCheckout,
  type RemoteDevMachine,
  type RemoteDevSession,
} from '../../lib/remote-dev'

type Machine = Pick<RemoteDevMachine, 'machineId' | 'name'>

const messageOf = (error: unknown, fallback: string) =>
  error instanceof Error && error.message ? error.message : fallback

const codeOf = (error: unknown) => (error instanceof RemoteDevError ? error.code : undefined)

/** A refusal in the person's words: a session or queue that moved on says to look again. */
function refusalText(error: unknown, fallback: string): string {
  const code = codeOf(error)
  if (code === 'stale_generation') return 'The session changed since this was read. Look again.'
  if (code === 'stale_version') return 'The queue changed since this was read. Look again.'
  if (code === 'already_completed' || code === 'not_found')
    return 'That was already answered or has expired.'
  return messageOf(error, fallback)
}

/**
 * The permission prompts the session's harness waits on, with Approve and Deny where this browser
 * may control the machine. The machine's approval authority decides; a refused answer re-reads.
 */
export function SessionApprovals(props: {
  workspaceId: string
  machine: Machine
  session: RemoteDevSession
  canControl: boolean
  onChanged: () => void
}) {
  const [items, setItems] = createSignal<readonly RemoteDevApproval[]>()
  const [loading, setLoading] = createSignal(false)
  const [busy, setBusy] = createSignal<string>()
  const [notice, setNotice] = createSignal<string>()
  let alive = true
  const read = async () => {
    setLoading(true)
    try {
      const next = await readRemoteApprovals(props.workspaceId, props.machine, props.session)
      if (alive) setItems(next)
    } catch (error) {
      if (alive) setNotice(messageOf(error, 'The permission prompts could not be read.'))
    } finally {
      if (alive) setLoading(false)
    }
  }
  onCleanup(() => (alive = false))
  onSettled(() => void read())
  const answer = async (approval: RemoteDevApproval, decision: 'approved' | 'denied') => {
    if (busy()) return
    setBusy(approval.requestId)
    setNotice(undefined)
    try {
      await answerRemoteApproval(
        props.workspaceId,
        props.machine,
        props.session,
        approval,
        decision
      )
      props.onChanged()
    } catch (error) {
      if (alive) setNotice(refusalText(error, 'The answer was not taken.'))
    } finally {
      if (alive) setBusy(undefined)
      await read()
    }
  }
  return (
    <section class="flex flex-col gap-2" aria-label="Waiting for you">
      <div class="flex items-center justify-between gap-2">
        <h3 class="font-medium">Waiting for you</h3>
        <Show when={loading()}>
          <Spinner size="inline" label="Reading permission prompts" />
        </Show>
      </div>
      <Show when={notice()}>
        {(text) => (
          <p role="alert" class="text-destructive text-xs">
            {text()}
          </p>
        )}
      </Show>
      <Show
        when={(items()?.length ?? 0) > 0}
        fallback={
          <Show when={items()}>
            <p class="text-muted-foreground">No permission prompts.</p>
          </Show>
        }
      >
        <ItemGroup listLabel="Permission prompts">
          <For each={items()}>
            {(approval) => (
              <ItemGroupEntry
                variant="outline"
                size="lg"
                stackTrailing
                trailing={
                  <Show
                    when={props.canControl}
                    fallback={<span class="text-muted-foreground text-xs">View only</span>}
                  >
                    <div class="flex gap-2">
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        touchTarget="comfortable"
                        disabled={busy() !== undefined}
                        onClick={() => void answer(approval, 'denied')}
                      >
                        Deny
                      </Button>
                      <Button
                        type="button"
                        size="sm"
                        touchTarget="comfortable"
                        disabled={busy() !== undefined}
                        onClick={() => void answer(approval, 'approved')}
                      >
                        Approve
                      </Button>
                    </div>
                  </Show>
                }
              >
                <ItemTitle>{approval.prompt}</ItemTitle>
                <ItemDescription>Asked on {props.machine.name}, allows it once</ItemDescription>
              </ItemGroupEntry>
            )}
          </For>
        </ItemGroup>
      </Show>
    </section>
  )
}

const encoder = new TextEncoder()

/**
 * The session's follow-up queue: write one, see what waits, take one out, and send the next one
 * when the agent can take it. Send is one press for one message; an answer the machine could not
 * confirm is said so and never sent again from here.
 */
export function SessionFollowUps(props: {
  workspaceId: string
  machine: Machine
  session: RemoteDevSession
}) {
  const [queue, setQueue] = createSignal<FollowUpQueueSnapshot>()
  const [unavailable, setUnavailable] = createSignal<string>()
  const [text, setText] = createSignal('')
  const [busy, setBusy] = createSignal(false)
  const [notice, setNotice] = createSignal<string>()
  let alive = true
  const read = async () => {
    try {
      const next = await readRemoteFollowUps(props.workspaceId, props.machine, props.session)
      if (alive) setQueue(next)
    } catch (error) {
      if (alive) setUnavailable(refusalText(error, 'Follow-ups cannot be read here.'))
    }
  }
  onCleanup(() => (alive = false))
  onSettled(() => void read())
  const tooLong = () => encoder.encode(text()).byteLength > FOLLOW_UP_TEXT_MAX_BYTES
  const change = async (work: (version: number) => Promise<FollowUpQueueSnapshot>) => {
    const current = queue()
    if (busy() || !current) return false
    setBusy(true)
    setNotice(undefined)
    try {
      const next = await work(current.version)
      if (alive) setQueue(next)
      return true
    } catch (error) {
      if (alive) setNotice(refusalText(error, 'That did not reach the session.'))
      await read()
      return false
    } finally {
      if (alive) setBusy(false)
    }
  }
  const send = async () => {
    const message = text().trim()
    if (!message || tooLong()) return
    const queued = await change((version) =>
      queueRemoteFollowUp(props.workspaceId, props.machine, props.session, version, message)
    )
    if (!queued) return
    setText('')
    // The person pressed Send: the message goes now when the agent can take it, else it waits.
    if (queue()?.delivery === 'ready' && queue()?.items.length === 1) await deliver()
  }
  const deliver = () =>
    change((version) =>
      deliverRemoteFollowUp(props.workspaceId, props.machine, props.session, version)
    )
  const remove = (messageId: string) =>
    change((version) =>
      removeRemoteFollowUp(props.workspaceId, props.machine, props.session, version, messageId)
    )
  const waiting = () => queue()?.items.filter((item) => item.state === 'queued') ?? []
  const ambiguous = () =>
    queue()?.lastDelivery?.status === 'ambiguous' ||
    queue()?.items.some((item) => item.state === 'ambiguous')
  return (
    <section class="flex flex-col gap-2" aria-label="Follow up">
      <h3 class="font-medium">Follow up</h3>
      <Show
        when={queue()}
        fallback={
          <Show
            when={unavailable()}
            fallback={<Spinner size="inline" label="Reading follow-ups" />}
          >
            {(why) => <p class="text-muted-foreground">{why()}</p>}
          </Show>
        }
      >
        {(current) => (
          <Show
            when={current().delivery !== 'unavailable' || current().items.length > 0}
            fallback={
              <p class="text-muted-foreground">
                This session takes follow-ups in its terminal on {props.machine.name}.
              </p>
            }
          >
            <Show when={ambiguous()}>
              <Callout size="sm" variant="warning">
                {props.machine.name} could not confirm the last follow-up arrived. Check the session
                before you send it again.
              </Callout>
            </Show>
            <Show when={waiting().length > 0}>
              <ItemGroup listLabel="Queued follow-ups">
                <For each={waiting()}>
                  {(item, index) => (
                    <ItemGroupEntry
                      variant="outline"
                      size="sm"
                      trailing={
                        <Button
                          type="button"
                          variant="ghost"
                          size="sm"
                          disabled={busy()}
                          onClick={() => void remove(item.id)}
                        >
                          Remove
                        </Button>
                      }
                    >
                      <ItemTitle>{index() === 0 ? 'Next' : `Queued ${index() + 1}`}</ItemTitle>
                      <ItemDescription>{item.text}</ItemDescription>
                    </ItemGroupEntry>
                  )}
                </For>
              </ItemGroup>
            </Show>
            <FormField label="Message">
              <Textarea
                name="remote-follow-up"
                size="comfortable"
                value={text()}
                placeholder="Tell the agent what to do next"
                aria-invalid={tooLong() ? 'true' : undefined}
                onInput={(event) => setText(event.currentTarget.value)}
              />
            </FormField>
            <Show when={tooLong()}>
              <p role="alert" class="text-destructive text-xs">
                That message is too long for one follow-up.
              </p>
            </Show>
            <Show when={notice()}>
              {(message) => (
                <p role="alert" class="text-destructive text-xs">
                  {message()}
                </p>
              )}
            </Show>
            <div class="flex flex-wrap justify-end gap-2">
              <Show when={waiting().length > 0 && current().delivery === 'ready'}>
                <Button
                  type="button"
                  variant="outline"
                  disabled={busy()}
                  onClick={() => void deliver()}
                >
                  Send next
                </Button>
              </Show>
              <Button
                type="button"
                disabled={busy() || !text().trim() || tooLong()}
                onClick={() => void send()}
              >
                {current().delivery === 'ready' && waiting().length === 0 ? 'Send' : 'Queue'}
              </Button>
            </div>
            <Show when={current().delivery === 'busy'}>
              <p class="text-muted-foreground text-xs">
                The agent is working. Queued follow-ups wait until you send the next one.
              </p>
            </Show>
          </Show>
        )}
      </Show>
    </section>
  )
}

/**
 * A new session in a checkout on one machine, running that machine's default harness, with an
 * optional first prompt. It opens the new session's sheet once the machine started it.
 */
export function StartSessionDialog(props: {
  workspaceId: string
  machine: Machine
  onClose: () => void
  onStarted: (runtimeSessionId: string) => void
}) {
  const [checkouts, setCheckouts] = createSignal<readonly RemoteDevCheckout[]>()
  const [failed, setFailed] = createSignal<string>()
  const [choice, setChoice] = createSignal<string>()
  const [prompt, setPrompt] = createSignal('')
  const [starting, setStarting] = createSignal(false)
  let alive = true
  onCleanup(() => (alive = false))
  onSettled(() => {
    readRemoteCheckouts(props.workspaceId, props.machine).then(
      (found) => {
        if (!alive) return
        setCheckouts(found)
        setChoice(found[0]?.worktreeId)
      },
      (error: unknown) => alive && setFailed(messageOf(error, 'The checkouts could not be read.'))
    )
  })
  const chosen = () => checkouts()?.find((checkout) => checkout.worktreeId === choice())
  const start = async () => {
    const checkout = chosen()
    if (!checkout || starting()) return
    setStarting(true)
    setFailed(undefined)
    try {
      const started = await startRemoteSession(props.workspaceId, props.machine, checkout, prompt())
      props.onStarted(started.runtimeSessionId)
    } catch (error) {
      if (alive) setFailed(refusalText(error, 'The session did not start.'))
    } finally {
      if (alive) setStarting(false)
    }
  }
  return (
    <ModalDialog
      open
      size="fit"
      title={`New session on ${props.machine.name}`}
      onClose={() => props.onClose()}
      footer={
        <div class="flex justify-end gap-2">
          <Button type="button" variant="ghost" onClick={() => props.onClose()}>
            Cancel
          </Button>
          <Button type="button" disabled={!chosen() || starting()} onClick={() => void start()}>
            {starting() ? 'Starting…' : 'Start'}
          </Button>
        </div>
      }
    >
      <div class="flex min-w-0 flex-col gap-4 text-sm">
        <p class="text-muted-foreground">
          The session runs on {props.machine.name} with its default harness, in a terminal there.
        </p>
        <Show
          when={checkouts()}
          fallback={
            <Show when={!failed()}>
              <Spinner size="inline" label="Reading checkouts" />
            </Show>
          }
        >
          {(found) => (
            <Show
              when={found().length > 0}
              fallback={
                <p class="text-muted-foreground">
                  {props.machine.name} has no checkout ready. Add a project there first.
                </p>
              }
            >
              <FormField label="Checkout">
                <NativeSelect
                  name="remote-start-checkout"
                  value={choice()}
                  options={found().map((checkout) => ({
                    value: checkout.worktreeId,
                    label: checkout.branch
                      ? `${checkout.label} · ${checkout.branch}`
                      : checkout.label,
                  }))}
                  onChange={(event) => setChoice(event.currentTarget.value)}
                />
              </FormField>
              <FormField label="First prompt (optional)">
                <Textarea
                  name="remote-start-prompt"
                  size="comfortable"
                  value={prompt()}
                  placeholder="What should the agent do?"
                  onInput={(event) => setPrompt(event.currentTarget.value)}
                />
              </FormField>
            </Show>
          )}
        </Show>
        <Show when={failed()}>
          {(message) => (
            <p role="alert" class="text-destructive text-xs">
              {message()}
            </p>
          )}
        </Show>
      </div>
    </ModalDialog>
  )
}
