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
import { Show } from 'solid-js'

import { automationErrorCode } from './automations-model'
import type { Automation, AutomationsService } from './platform'

/** Only the person's own automations go, and only where the shell can ask the host to. */
export const canDeleteAutomation = (service: AutomationsService, automation: Automation) =>
  service.remove !== undefined && automation.builtIn !== true

/**
 * Deletes it at the version shown. One that is already gone counts as deleted; anything else the
 * host refuses is thrown.
 */
export async function deleteAutomation(
  service: AutomationsService,
  workspaceId: string,
  automation: Automation
): Promise<true> {
  if (automation.builtIn === true) throw new Error('AUTOMATION_BUILT_IN')
  if (!service.remove) throw new Error('automations_outdated')
  try {
    await service.remove(workspaceId, automation.automationId, automation.version)
  } catch (failure) {
    if (automationErrorCode(failure) !== 'AUTOMATION_NOT_FOUND') throw failure
  }
  return true
}

/** Asks before one of the person's own automations is deleted (adea#529). */
export function AutomationDeleteDialog(props: {
  automation: Automation | undefined
  onAnswer: (confirmed: boolean) => void
}) {
  return (
    <AlertDialog
      open={props.automation !== undefined}
      onOpenChange={(open) => !open && props.onAnswer(false)}
    >
      <Show when={props.automation}>
        {(automation) => (
          <AlertDialogContent data-automation-delete="">
            <AlertDialogHeader class="min-w-0">
              <AlertDialogTitle>
                <span class="block truncate" title={automation().spec.name}>
                  {`Delete ${automation().spec.name}?`}
                </span>
              </AlertDialogTitle>
              <AlertDialogDescription>
                It will not run again, on a schedule or by webhook. This cannot be undone.
              </AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogCancel as={Button} type="button" variant="outline">
                Cancel
              </AlertDialogCancel>
              <Button type="button" variant="destructive" onClick={() => props.onAnswer(true)}>
                Delete automation
              </Button>
            </AlertDialogFooter>
          </AlertDialogContent>
        )}
      </Show>
    </AlertDialog>
  )
}
