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
import { Check } from '@lucide/solid'
import { createSignal, Show } from 'solid-js'

import type { AutomationPayerRequest } from './automation-run-now'

/** The gate's one line: where the agent steps run, who pays, and that nothing runs until Start. */
export const AUTOMATION_PAYER_COPY =
  'Its agent steps run on this computer in the checkout set for them, and the agent that runs them pays with its own account. Nothing runs until Start.'

/**
 * The payer gate for Run now on an automation with agent steps (adea#446 Morning brief): the same
 * Confirm payer and Start a task or a chat turn shows, so a run never spends before the person
 * confirmed who pays. Not now starts nothing.
 */
export function AutomationPayerDialog(props: {
  request: AutomationPayerRequest | undefined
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
          <AlertDialogContent data-automation-payer-gate="">
            <AlertDialogHeader class="min-w-0">
              <AlertDialogTitle>
                <span class="block truncate" title={request().automation.spec.name}>
                  {request().automation.spec.name}
                </span>
              </AlertDialogTitle>
              <AlertDialogDescription>{AUTOMATION_PAYER_COPY}</AlertDialogDescription>
            </AlertDialogHeader>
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
