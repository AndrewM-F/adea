import type { AgentHqApiClient } from '@adea-ai/api-client'
import { Button } from '@adea-ai/ui/components/ui/button'
import { Text } from '@adea-ai/ui/components/ui/typography'
import { createResource, lazy, Show, Suspense } from 'solid-js'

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
  agentLabel: string
  onTimelineChange: () => void
}) {
  const [receipt, { refetch }] = createResource(
    () => ({
      workspaceId: props.workspaceId,
      intentId: props.intentId,
      epoch: props.audienceEpoch,
    }),
    async ({ workspaceId, intentId }) =>
      (await props.client.getLeadTurnStatus(workspaceId, intentId)).leadTurn
  )
  return (
    <section
      class="flex flex-col gap-1"
      aria-label={`Your turn for ${props.agentLabel}`}
      data-group-lead-turn={props.intentId}
    >
      <Show
        when={!receipt.error && receipt()}
        keyed
        fallback={
          <Show
            when={receipt.error}
            fallback={
              <Text variant="caption" tone="muted" role="status">
                Loading this turn…
              </Text>
            }
          >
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
          <Suspense
            fallback={
              <Text variant="caption" tone="muted" role="status">
                Loading this turn…
              </Text>
            }
          >
            <LeadTurnControls
              client={props.client}
              workspaceId={props.workspaceId}
              channelId={props.channelId}
              audienceEpoch={props.audienceEpoch}
              receipt={turn}
              onTimelineChange={props.onTimelineChange}
            />
          </Suspense>
        )}
      </Show>
    </section>
  )
}
