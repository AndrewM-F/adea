import { MachineNotConnectedError, type AgentHqApiClient } from '@adea-ai/api-client'
import { useCreateMessageMutation } from '@adea-ai/data'
import {
  LEAD_PROFILE_NOT_ON_DEVICE,
  LEAD_TURN_MACHINE_MISMATCH,
  LEAD_TURN_MESSAGE_CONFLICT,
} from '@adea-ai/types'
import type { AgentSummary, ChannelSummary } from '@adea-ai/types'
import { Button } from '@adea-ai/ui/components/ui/button'
import { Textarea } from '@adea-ai/ui/components/ui/textarea'
import { createSignal, createUniqueId, flush, Show } from 'solid-js'
import { createNoticeToast } from '@adea-ai/app-ui/lib/notify'

import { createComposerSubmissionIdentity } from './composer-submission-identity'
import { isWorkspaceLeadConversation } from './lead-conversation-model'
import { leadTurnMachineMismatchCopy, leadTurnMessageConflictCopy } from './lead-turn-presentation'
import { leadTurnRefusalState } from './lead-turn-state'
import { machineChoiceCopy, machineSelection } from './machine-selection'
import { createClientRequestId } from './request-id'
import { LEAD_PROFILE_NOT_ON_DEVICE_DETAIL } from './workspace-lead-setup'

/**
 * Whether the map may send Octy a turn now, and what the person reads about the machine. The map
 * routes nothing itself: a turn goes to the machine this browser connected (the person's
 * choice, or the primary device), and a turn for an offline machine waits there, queued.
 */
export function dispatchReadiness(
  workspaceId: string
): Readonly<{ canSend: boolean; note: string | null }> {
  const choice = machineSelection(workspaceId)?.choice
  if (choice === undefined || choice === null)
    return {
      canSend: false,
      note: 'No machine connected. Approve this browser on another of your machines.',
    }
  if (!choice.machine) return { canSend: false, note: machineChoiceCopy(choice) }
  return { canSend: true, note: machineChoiceCopy(choice) }
}

/** A refused send in plain words; the draft is kept for every one of them. */
export function dispatchErrorMessage(error: unknown): string {
  const refusal = leadTurnRefusalState(error)
  if (refusal === LEAD_TURN_MACHINE_MISMATCH)
    return leadTurnMachineMismatchCopy('the machine it started on')
  if (refusal === LEAD_TURN_MESSAGE_CONFLICT) return leadTurnMessageConflictCopy('Your machine')
  if (refusal === LEAD_PROFILE_NOT_ON_DEVICE)
    return `${LEAD_PROFILE_NOT_ON_DEVICE_DETAIL} Your message is kept here.`
  if (error instanceof MachineNotConnectedError)
    return 'Connect one of your machines to message Octy.'
  return 'Your message could not be sent. It is kept here; try again.'
}

/**
 * "Message Octy" from a map area (#489): a lead turn sent through the call Agent view's composer
 * makes, `createMessage` with `leadTurn: true` in the lead's own conversation. The area only
 * prefills what the message is about; nothing about the area is bound or hidden in the request.
 */
export function VirtualSceneDispatch(props: {
  client: AgentHqApiClient
  workspaceId: string
  lead: AgentSummary | undefined
  leadChannel: ChannelSummary | undefined
  /** The area the person is pointing at; absent for the lead's own conversation. */
  about: string | undefined
  onSent: (leadChannelId: string) => void
}) {
  const createMessage = useCreateMessageMutation(
    () => props.client,
    () => props.workspaceId,
    () => props.leadChannel?.id ?? ''
  )
  // A send whose answer was lost keeps its key, so trying it again cannot start a second turn.
  const identity = createComposerSubmissionIdentity(createClientRequestId)
  const [open, setOpen] = createSignal(false)
  const [draft, setDraft] = createSignal('')
  const [error, setError] = createSignal<string | null>(null)
  const [sent, setSent] = createSignal(false)
  // The outcome of a send is a toast; the scene keeps its layout.
  createNoticeToast(error, { key: 'virtual-scene-dispatch-error' })
  const leadName = () => props.lead?.name ?? 'Octy'
  createNoticeToast(() => sent() && `Sent to ${leadName()}. Follow it in the Lead thread.`, {
    key: 'virtual-scene-dispatch-sent',
    tone: 'success',
  })
  const usable = () => isWorkspaceLeadConversation(props.leadChannel, props.lead)
  const readiness = () => dispatchReadiness(props.workspaceId)
  // The button and the form take each other's place, so each hands keyboard focus to the other.
  let trigger: HTMLButtonElement | undefined
  let form: HTMLFormElement | undefined
  let message: HTMLTextAreaElement | undefined
  const noteId = createUniqueId()
  const begin = () => {
    setDraft(props.about ? `About “${props.about}”: ` : '')
    setError(null)
    setSent(false)
    setOpen(true)
    flush()
    message?.focus()
  }
  const end = () => {
    const held = form?.contains(document.activeElement)
    setOpen(false)
    flush()
    if (held) trigger?.focus()
  }
  const send = async (event: SubmitEvent) => {
    event.preventDefault()
    const bodyText = draft().trim()
    const channel = props.leadChannel
    if (!bodyText || !channel || !readiness().canSend || createMessage.isPending) return
    setError(null)
    try {
      await createMessage.mutateAsync({
        bodyText,
        idempotencyKey: identity.key({
          channelId: channel.id,
          bodyText,
          artifactIds: [],
          mentions: [],
        }),
        mentions: [],
        leadTurn: true,
      })
      identity.reset()
      // What was typed while it was sent is the next message, so it stays open.
      if (draft().trim() === bodyText) {
        setDraft('')
        end()
      }
      setSent(true)
      props.onSent(channel.id)
    } catch (failure) {
      setError(dispatchErrorMessage(failure))
    }
  }

  return (
    <Show when={usable()}>
      <div class="grid gap-2" data-virtual-scene-dispatch>
        <Show
          when={open()}
          fallback={
            <Button
              ref={(element) => (trigger = element)}
              size="sm"
              variant="outline"
              class="min-w-0"
              onClick={begin}
            >
              <span class="truncate">Message {leadName()}</span>
            </Button>
          }
        >
          <form
            ref={(element) => (form = element)}
            class="grid gap-2"
            onSubmit={(event) => void send(event)}
          >
            <Textarea
              ref={(element: HTMLTextAreaElement) => (message = element)}
              aria-label={`Message ${leadName()}`}
              aria-describedby={readiness().note ? noteId : undefined}
              rows={2}
              value={draft()}
              onInput={(event) => setDraft(event.currentTarget.value)}
            />
            <div class="flex flex-wrap items-center gap-2">
              <Button
                type="submit"
                size="sm"
                class="max-w-full min-w-0"
                disabled={!draft().trim() || !readiness().canSend}
                // Not `disabled` while it sends: a refused send leaves the focus where it was.
                aria-disabled={createMessage.isPending ? 'true' : undefined}
              >
                <span class="truncate">Send to {leadName()}</span>
              </Button>
              <Button type="button" size="sm" variant="ghost" onClick={end}>
                Cancel
              </Button>
            </div>
          </form>
        </Show>
        <Show when={open() && readiness().note}>
          {(note) => (
            <p id={noteId} class="text-xs text-muted-foreground">
              {note()}
            </p>
          )}
        </Show>
      </div>
    </Show>
  )
}
