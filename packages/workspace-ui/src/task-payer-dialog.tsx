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
import { providerName } from '@adea-ai/types/model-providers'
import { Check } from '@lucide/solid'
import { createSignal, Show } from 'solid-js'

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

/**
 * The payer gate for a task Octy is about to start (the Tasks sidebar's Add a task, a queued board
 * card, a due follow-up): the same Confirm payer and Start a chat turn shows, so a task never spends
 * before the person confirmed the model and payer. Not now leaves the task queued; its conversation
 * keeps the turn's own Confirm payer and Start.
 */
export function TaskPayerDialog(props: {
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
                <span class="block truncate" title={request().task.title}>
                  {request().task.title}
                </span>
              </AlertDialogTitle>
              <AlertDialogDescription>{taskPayerDescription(request())}</AlertDialogDescription>
            </AlertDialogHeader>
            <div
              aria-label="Model and payer"
              class="flex min-w-0 items-center gap-2.5 rounded-md bg-foreground/4 px-3 py-2.5 text-sm"
              title={`${providerName(request().funding.provider)} · payer ${request().funding.fundingOwner.displayName}`}
            >
              <span
                aria-hidden="true"
                class="grid size-7 shrink-0 place-items-center rounded-lg bg-primary-subtle text-xs font-bold text-primary"
              >
                {providerName(request().funding.provider).charAt(0).toUpperCase()}
              </span>
              <span class="flex min-w-0 flex-1 flex-col">
                <span class="truncate font-semibold">{request().funding.providerModel}</span>
                <span class="truncate text-xs text-muted-foreground">
                  {request().funding.fundingOwner.displayName} ·{' '}
                  {AUTH_LABELS[request().funding.authKind]}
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
