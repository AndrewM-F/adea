import type { AgentHqApiClient, ApiLeadTurnStatus } from '@adea-ai/api-client'
import { LoadingIndicator } from '@adea-ai/app-ui/components/loading-indicator'
import { Button } from '@adea-ai/ui/components/ui/button'
import { Text } from '@adea-ai/ui/components/ui/typography'
import { createEffect, createSignal, Loading, Show } from 'solid-js'
import { lazy } from '@adea-ai/app-ui/lib/lazy-surface'

// The same lazy entry the 1:1 lead conversation uses, so a group adds no second copy of the controls.
const LeadTurnControls = lazy(() =>
  import('./lead-chat').then((module) => ({ default: module.LeadTurnControls }))
)

/**
 * The addresser's own admitted group turn, run with the controls a 1:1 lead turn uses (adea-ai/adea#1825):
 * prepare on the lead's machine, review model and payer, start, cancel, child jobs. The controls start
 * from this turn's own intent, never the group's latest turn, so one member never drives another's.
 * While the machine is offline the prepare stays queued for it and the controls say so; nothing runs
 * elsewhere. Authority stays on the server: every step is re-proved for the claim holder.
 */
export function GroupLeadTurnRun(props: {
  client: AgentHqApiClient
  workspaceId: string
  channelId: string
  audienceEpoch: number
  intentId: string
  /** This view just asked for the turn: its preparation starts at once, as in a 1:1 conversation. */
  sent: boolean
  /** When the turn was asked: one asked long ago waits for the person and does not read as preparing. */
  askedAt?: string
  agentLabel: string
  agentAvatar?: string
  onTimelineChange: () => void
}) {
  // Read beside the controls rather than through a Loading boundary: the section says itself that
  // the turn is loading or could not be read. A re-read keeps the turn shown until it answers.
  const [read, setRead] = createSignal<Readonly<{ turn?: ApiLeadTurnStatus; error?: unknown }>>({})
  const [reads, setReads] = createSignal(0)
  const refetch = () => setReads((count) => count + 1)
  createEffect(
    () => {
      void reads()
      return {
        workspaceId: props.workspaceId,
        intentId: props.intentId,
        epoch: props.audienceEpoch,
      }
    },
    ({ workspaceId, intentId }) => {
      let current = true
      setRead((previous) => ({ turn: previous.turn }))
      props.client.getLeadTurnStatus(workspaceId, intentId).then(
        ({ leadTurn }) => {
          if (current) setRead({ turn: leadTurn })
        },
        (error: unknown) => {
          if (current) setRead((previous) => ({ turn: previous.turn, error }))
        }
      )
      return () => {
        current = false
      }
    }
  )
  const receipt = () => read().turn
  // The controls size by their container, so in a message bubble, which fits its content, they would
  // be only as wide as the message's own words. The turn therefore asks for a width of its own.
  return (
    <section
      class="flex w-96 max-w-full flex-col gap-1"
      aria-label={`Your turn for ${props.agentLabel}`}
      data-group-lead-turn={props.intentId}
    >
      <Show
        when={!read().error && receipt()}
        keyed
        fallback={
          <Show when={read().error} fallback={<LoadingIndicator label="Loading this turn" />}>
            <span class="flex flex-wrap items-center gap-2">
              <Text variant="caption" tone="muted" role="status">
                This turn’s status could not be read. Nothing was started or moved.
              </Text>
              <Button size="xs" variant="outline" onClick={() => void refetch()}>
                Read again
              </Button>
            </span>
          </Show>
        }
      >
        {(turn) => (
          <Loading fallback={<LoadingIndicator label="Loading this turn" />}>
            <LeadTurnControls
              class="mx-5"
              client={props.client}
              workspaceId={props.workspaceId}
              channelId={props.channelId}
              audienceEpoch={props.audienceEpoch}
              receipt={turn}
              sent={props.sent}
              sentAt={() => props.askedAt}
              onTimelineChange={props.onTimelineChange}
              // Empty for an Agent without a picture: absent would show Octy's face as its own.
              agentAvatar={props.agentAvatar ?? ''}
            />
          </Loading>
        )}
      </Show>
    </section>
  )
}
