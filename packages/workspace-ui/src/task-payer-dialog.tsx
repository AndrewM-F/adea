import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@adea-ai/ui/components/ui/alert-dialog'
import { Button } from '@adea-ai/ui/components/ui/button'
import { ScrollArea } from '@adea-ai/ui/components/ui/scroll-area'
import { modelDisplayName, providerName } from '@adea-ai/types/model-providers'
import { Check } from '@lucide/solid'
import type { AgentHqApiClient } from '@adea-ai/api-client'
import { settledData, useWorkspaceMembersQuery } from '@adea-ai/data'
import { createSignal, Show } from 'solid-js'

import { payerName } from './lead-payer'
import type { PrivateContentResolver } from './platform'
import { TaskObjective } from './private-task-objective'
import { ProviderMark } from './provider-mark'
import type { TaskPayerRequest } from './task-agent-runner'

const AUTH_LABELS = {
  api_key: 'API key',
  provider_subscription: 'Subscription',
  local_runtime: 'Local runtime',
} as const

/** The payer gate's one line of copy: what starts, and that nothing runs until Start. */
export function taskPayerDescription(request: TaskPayerRequest): string {
  return request.followUp
    ? 'Octy’s check on this task is due. Confirm who pays before it starts.'
    : 'Octy is ready to work on this task. Confirm who pays before it starts.'
}

const hasMoreToRead = ({ followUp, task }: TaskPayerRequest) =>
  Boolean(followUp || task.objectiveContentRefId) ||
  Boolean(task.objective && task.objective.trim() !== task.title)

/** A sealed description stays on this device: Octy's message is written without it. */
const sendsTitleOnly = ({ followUp, task }: TaskPayerRequest) =>
  !followUp && !task.objective && Boolean(task.objectiveContentRefId)

/** Who asked for the work, when that is not the person looking. */
function otherRequester(request: TaskPayerRequest, currentUserId: string | undefined) {
  const { followUp, task } = request
  const scheduledBy = followUp?.author === 'person' ? followUp.scheduledByUserId : undefined
  const userId = scheduledBy ?? task.creator.userId
  if (!currentUserId || userId === currentUserId) return undefined
  return { userId, verb: scheduledBy ? 'Check scheduled by' : 'Task created by' }
}

function RequesterLine(props: {
  client: AgentHqApiClient
  requester: Readonly<{ userId: string; verb: string }>
  workspaceId: string
}) {
  const members = useWorkspaceMembersQuery(props.client, () => props.workspaceId)
  const name = () =>
    settledData(members)?.members.find(({ userId }) => userId === props.requester.userId)
      ?.displayName ?? 'another person'
  return (
    <p class="m-0 text-xs text-muted-foreground" data-task-requester="">
      {props.requester.verb} {name()}
    </p>
  )
}

/**
 * The payer gate for a task Octy is about to start (the Tasks sidebar's Add a task, a queued board
 * card, a due follow-up): the same Confirm payer and Start a chat turn shows, so a task never spends
 * before the person confirmed the model and payer. Not now leaves the task queued; its conversation
 * keeps the turn's own Confirm payer and Start.
 */
export function TaskPayerDialog(props: {
  client: AgentHqApiClient
  currentUserId?: string
  privateContent?: PrivateContentResolver
  request: TaskPayerRequest | undefined
  onAnswer: (confirmed: boolean) => void
}) {
  const [confirmed, setConfirmed] = createSignal(false)
  const answer = (value: boolean) => {
    setConfirmed(false)
    props.onAnswer(value)
  }
  return (
    <AlertDialog open={props.request !== undefined} onOpenChange={(open) => !open && answer(false)}>
      <Show when={props.request}>
        {(request) => (
          <AlertDialogContent data-task-payer-gate="">
            <AlertDialogHeader class="min-w-0">
              <AlertDialogTitle>
                <span class="block wrap-anywhere">{request().task.title}</span>
              </AlertDialogTitle>
              <AlertDialogDescription>{taskPayerDescription(request())}</AlertDialogDescription>
            </AlertDialogHeader>
            <Show when={hasMoreToRead(request())}>
              <div class="min-w-0 rounded-md border">
                <ScrollArea role="region" aria-label="Request" class="max-h-48">
                  <p class="m-0 px-3 py-2.5 text-sm whitespace-pre-wrap wrap-anywhere">
                    <Show
                      when={request().followUp}
                      fallback={
                        <TaskObjective
                          privateContent={props.privateContent}
                          task={request().task}
                        />
                      }
                    >
                      {(followUp) => <>{followUp().title}</>}
                    </Show>
                  </p>
                </ScrollArea>
              </div>
            </Show>
            <Show when={sendsTitleOnly(request())}>
              <p class="m-0 text-xs text-muted-foreground">
                This description is private. Octy gets only the title.
              </p>
            </Show>
            <Show when={otherRequester(request(), props.currentUserId)}>
              {(requester) => (
                <RequesterLine
                  client={props.client}
                  requester={requester()}
                  workspaceId={request().workspaceId}
                />
              )}
            </Show>
            <div
              aria-label="Model and payer"
              class="flex min-w-0 items-center gap-2.5 rounded-md bg-foreground/4 px-3 py-2.5 text-sm"
              title={`${providerName(request().funding.provider)} · payer ${payerName(request().funding)}`}
            >
              <span
                aria-hidden="true"
                class="grid size-7 shrink-0 place-items-center rounded-lg bg-primary-subtle text-primary"
              >
                <ProviderMark
                  providerId={request().funding.provider}
                  name={providerName(request().funding.provider)}
                  class="size-4"
                />
              </span>
              <span class="flex min-w-0 flex-1 flex-col">
                <span class="truncate font-semibold">
                  {modelDisplayName(request().funding.providerModel)}
                </span>
                <span class="truncate text-xs text-muted-foreground">
                  {payerName(request().funding)} · {AUTH_LABELS[request().funding.authKind]}
                </span>
              </span>
            </div>
            <AlertDialogFooter class="min-w-0 sm:flex-wrap">
              <AlertDialogCancel as={Button} type="button" variant="outline">
                Not now
              </AlertDialogCancel>
              <Button
                type="button"
                variant={confirmed() ? 'secondary' : 'outline'}
                aria-pressed={confirmed() ? 'true' : 'false'}
                onClick={() => setConfirmed(!confirmed())}
              >
                <Show when={confirmed()}>
                  <Check aria-hidden="true" />
                </Show>
                {confirmed() ? 'Payer confirmed' : 'Confirm payer'}
              </Button>
              <Button type="button" disabled={!confirmed()} onClick={() => answer(true)}>
                Start
              </Button>
            </AlertDialogFooter>
          </AlertDialogContent>
        )}
      </Show>
    </AlertDialog>
  )
}
