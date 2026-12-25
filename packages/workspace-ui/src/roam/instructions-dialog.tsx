import { notifySuccess } from '@adea-ai/app-ui/lib/notify'
import type { RoamConnection } from '@adea-ai/types/roam/core'
import type { RoamPromptOps } from '@adea-ai/types/roam/prompts'
import { Button } from '@adea-ai/ui/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@adea-ai/ui/components/ui/dialog'
import { FormField } from '@adea-ai/ui/components/ui/field'
import { Input } from '@adea-ai/ui/components/ui/input'
import { Textarea } from '@adea-ai/ui/components/ui/textarea'
import { createSignal, Show } from 'solid-js'

import { promptErrorCopy } from './prompts-model'

export type EditedInstructions = Readonly<{
  instructions: string
  name: string
  text: string
  canEdit: boolean
}>

/** Writes instructions, changes them, or shows ones that are changed elsewhere. */
export function InstructionsDialog(props: {
  roam: RoamConnection<RoamPromptOps>
  /** The instructions to open; new ones without it. */
  instructions?: EditedInstructions
  onClose: () => void
}) {
  // The dialog opens once per text: a save is refused if that text changed since.
  const start = props.instructions
  const readOnly = start !== undefined && !start.canEdit
  const [name, setName] = createSignal('')
  const [text, setText] = createSignal(start?.text ?? '')
  const [busy, setBusy] = createSignal(false)
  const [problem, setProblem] = createSignal<string>()
  const [unnamed, setUnnamed] = createSignal(false)

  const save = async () => {
    if (busy() || readOnly) return
    const called = start?.name ?? name().trim()
    if (!called) {
      setUnnamed(true)
      return
    }
    setBusy(true)
    setProblem(undefined)
    try {
      if (start) {
        const { instructions, text: was } = start
        await props.roam.call('prompts.setInstructions', { instructions, text: text(), was })
      } else {
        await props.roam.call('prompts.addInstructions', { name: called, text: text() })
      }
      notifySuccess(start ? `${called} was updated.` : `${called} was added.`)
      props.onClose()
    } catch (error) {
      setProblem(promptErrorCopy(error))
    } finally {
      setBusy(false)
    }
  }

  return (
    <Dialog open onOpenChange={(open) => !open && !busy() && props.onClose()}>
      <DialogContent size="lg" data-roam-instructions-dialog="">
        <DialogHeader>
          <DialogTitle>{start?.name ?? 'Add instructions'}</DialogTitle>
          <DialogDescription>
            {readOnly
              ? 'Set outside this workspace, so they are changed there.'
              : 'Every agent in this workspace gets this text from its next answer on.'}
          </DialogDescription>
        </DialogHeader>
        <form
          id="roam-instructions"
          class="flex flex-col gap-4"
          onSubmit={(event) => {
            event.preventDefault()
            void save()
          }}
        >
          <Show when={!start}>
            <FormField label="Name" error={unnamed() ? 'Give the instructions a name.' : ''}>
              <Input
                value={name()}
                maxlength={200}
                placeholder="Code style"
                autocomplete="off"
                onInput={(event) => {
                  setUnnamed(false)
                  setName(event.currentTarget.value)
                }}
              />
            </FormField>
          </Show>
          <FormField label="Instructions" error={problem() ?? ''}>
            <Textarea
              value={text()}
              class="min-h-60"
              readonly={readOnly}
              onInput={(event) => setText(event.currentTarget.value)}
            />
          </FormField>
        </form>
        <DialogFooter>
          <Button type="button" variant="outline" disabled={busy()} onClick={props.onClose}>
            {readOnly ? 'Close' : 'Cancel'}
          </Button>
          <Show when={!readOnly}>
            <Button type="submit" form="roam-instructions" disabled={busy()}>
              {start ? 'Save' : 'Add'}
            </Button>
          </Show>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
