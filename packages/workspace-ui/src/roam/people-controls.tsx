import { notifyError } from '@adea-ai/app-ui/lib/notify'
import type { RoamRole, RoamStoppedRuns } from '@adea-ai/types/roam/people'
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@adea-ai/ui/components/ui/alert-dialog'
import { Button } from '@adea-ai/ui/components/ui/button'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@adea-ai/ui/components/ui/select'
import { createSignal, Show } from 'solid-js'

import { failureText, ROLES, stillRunningText } from './people-model'

type RoleOption = (typeof ROLES)[number]

export function RoleSelect(props: {
  label: string
  value: RoamRole
  disabled?: boolean
  onChange(role: RoamRole): void
}) {
  return (
    <Select<RoleOption>
      options={[...ROLES]}
      value={ROLES.find(({ value }) => value === props.value)}
      disabled={props.disabled}
      onChange={(option) => {
        if (option && option.value !== props.value) props.onChange(option.value)
      }}
      optionValue="value"
      optionTextValue="label"
      itemComponent={(item) => <SelectItem item={item.item}>{item.item.rawValue.label}</SelectItem>}
    >
      <SelectTrigger class="min-w-28" aria-label={props.label}>
        <SelectValue />
      </SelectTrigger>
      <SelectContent />
    </Select>
  )
}

export type Confirmation = Readonly<{
  title: string
  description: string
  action: string
  run(): void
}>

/** One dialog for every change that takes something away. */
export function ConfirmDialog(props: { asked: Confirmation | undefined; onClose(): void }) {
  return (
    <AlertDialog
      open={props.asked !== undefined}
      onOpenChange={(open: boolean) => !open && props.onClose()}
    >
      <Show when={props.asked}>
        {(asked) => (
          <AlertDialogContent>
            <AlertDialogHeader>
              <AlertDialogTitle class="min-w-0">
                <span class="block truncate leading-tight" title={asked().title}>
                  {asked().title}
                </span>
              </AlertDialogTitle>
              <AlertDialogDescription>{asked().description}</AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogCancel as={Button} type="button" variant="outline">
                Cancel
              </AlertDialogCancel>
              <AlertDialogAction
                as={Button}
                type="button"
                variant="destructive"
                onClick={() => asked().run()}
              >
                {asked().action}
              </AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        )}
      </Show>
    </AlertDialog>
  )
}

/** Runs one change at a time and says so when it failed. Nothing is resent by itself. */
export function createChange() {
  const [busy, setBusy] = createSignal(false)
  const run = async (doing: string, work: () => Promise<unknown>): Promise<boolean> => {
    setBusy(true)
    try {
      await work()
      return true
    } catch (error) {
      notifyError(failureText(error, doing), { key: 'roam-people' })
      return false
    } finally {
      setBusy(false)
    }
  }
  /** For a change that takes access away: says so when work may still be running. */
  const end = (doing: string, work: () => Promise<RoamStoppedRuns>) =>
    run(doing, async () => {
      const running = stillRunningText(await work())
      if (running) notifyError(running, { key: 'roam-people-runs' })
    })
  return { busy, run, end }
}
