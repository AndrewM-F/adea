/*
 * The New worktree popover's form. It loads the first time the popover opens; its checkbox is the
 * popover's, because the panes beside the sidebar share that control.
 */
import { displayBranch } from '../branch-name'
import { keepFocusWhile } from '@adea-ai/app-ui/lib/focus-when-drawn'
import { createNoticeToast } from '@adea-ai/app-ui/lib/notify'
import { Spinner } from '@adea-ai/ui/components/ui/spinner'
import { Button } from '@adea-ai/ui/components/ui/button'
import { Input } from '@adea-ai/ui/components/ui/input'
import { Label } from '@adea-ai/ui/components/ui/label'
import { NativeSelect } from '@adea-ai/ui/components/ui/native-select'
import { PopoverContent, PopoverTitle } from '@adea-ai/ui/components/ui/popover'
import { Text } from '@adea-ai/ui/components/ui/typography'
import { Show, createSignal, createUniqueId, onSettled, untrack } from 'solid-js'

import { createOutcome } from './dialog-outcome'
import type {
  NewWorktreePopoverProps,
  NewWorktreeRequest,
  NewWorktreeTarget,
} from './new-worktree-popover'

export function NewWorktreeForm(
  props: Omit<NewWorktreePopoverProps, 'target'> & {
    target: NewWorktreeTarget
    startSession: boolean
  }
) {
  const [name, setName] = createSignal(untrack(() => props.target.suggestedName))
  const [baseRef, setBaseRef] = createSignal(untrack(() => props.target.baseRefs[0] ?? 'HEAD'))
  const [error, setError] = createSignal<string>()
  createNoticeToast(error, { key: 'new-worktree' })
  const [busy, setBusy] = createSignal(false)
  const land = createOutcome((failure) => {
    if (failure) {
      setError(failure)
      holdBusy(false)
      return
    }
    setBusy(false)
    props.onOpenChange(false)
  })
  const id = createUniqueId()
  const nameId = `dev-new-worktree-name-${id}`
  const baseId = `dev-new-worktree-base-${id}`
  let input: HTMLInputElement | undefined
  /** The suggestion is selected so typing replaces it. */
  const focusName = () => {
    input?.focus()
    input?.select()
  }
  // A refusal keeps the popover open: the button that was pressed takes the keyboard back.
  const holdBusy = keepFocusWhile(setBusy, () => input)

  const request = (): NewWorktreeRequest => ({
    branchName: name().trim(),
    baseRef: baseRef(),
    startSession: props.startSession,
  })
  const settle = (run: (value: NewWorktreeRequest) => Promise<string | undefined>) => {
    if (busy() || name().trim() === '') return
    holdBusy(true)
    setError(undefined)
    void run(request()).then(land)
  }

  // A popover that is already open when its row is first drawn gives nothing the focus itself.
  onSettled(() => focusName())

  return (
    <PopoverContent
      hideArrow
      onOpenAutoFocus={(event: Event) => {
        event.preventDefault()
        focusName()
      }}
    >
      <form
        class="flex flex-col gap-3 p-2"
        data-slot="dev-new-worktree"
        onSubmit={(event) => {
          event.preventDefault()
          settle(props.onSubmit)
        }}
      >
        <PopoverTitle>
          <span class="block truncate" title={`New worktree in ${props.target.projectName}`}>
            New worktree in {props.target.projectName}
          </span>
        </PopoverTitle>
        <div class="flex flex-col gap-1.5">
          <Label for={nameId}>Branch name</Label>
          <Input
            id={nameId}
            ref={(element: HTMLInputElement) => (input = element)}
            value={name()}
            maxlength={200}
            spellcheck={false}
            autocomplete="off"
            onInput={(event) => setName(event.currentTarget.value)}
          />
        </div>
        <Show
          when={props.target.baseRefs.length > 1}
          fallback={
            <Text variant="caption" tone="muted">
              From {displayBranch(baseRef())}
            </Text>
          }
        >
          <div class="flex items-center gap-2">
            <Label for={baseId}>From</Label>
            <NativeSelect
              id={baseId}
              size="sm"
              wrapperClass="min-w-0 flex-1"
              value={baseRef()}
              options={props.target.baseRefs.map((ref) => ({
                value: ref,
                label: displayBranch(ref),
              }))}
              onChange={(event) => setBaseRef(event.currentTarget.value)}
            />
          </div>
        </Show>
        {props.children}
        <Show when={error() ? props.recovery?.() : undefined} keyed>
          {(recovery) => (
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={busy()}
              onClick={() => settle(recovery.run)}
            >
              {recovery.label}
            </Button>
          )}
        </Show>
        <Button type="submit" size="sm" disabled={busy() || name().trim() === ''}>
          <Show when={busy()}>
            <Spinner size="inline" label={false} />
          </Show>
          Create worktree
        </Button>
      </form>
    </PopoverContent>
  )
}
