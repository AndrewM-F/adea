/*
 * The sidebar's New worktree popover (Worktrees ON): a branch name prefilled with a suggestion and
 * selected on open, the base it branches from, and whether to start a session on it. Enter creates;
 * Escape closes. The trigger is the caller's `PopoverTrigger`, so the popover anchors to whichever
 * control opened it (the "New worktree" row or a project's button).
 */
import { displayBranch } from '../branch-name'
import { createNoticeToast } from '@adea-ai/app-ui/lib/notify'
import { Spinner } from '@adea-ai/ui/components/ui/spinner'
import { Button } from '@adea-ai/ui/components/ui/button'
import { Checkbox } from '@adea-ai/ui/components/ui/checkbox'
import { Input } from '@adea-ai/ui/components/ui/input'
import { Label } from '@adea-ai/ui/components/ui/label'
import { NativeSelect } from '@adea-ai/ui/components/ui/native-select'
import { Popover, PopoverContent, PopoverTitle } from '@adea-ai/ui/components/ui/popover'
import { Text } from '@adea-ai/ui/components/ui/typography'
import { Show, createMemo, createSignal, createUniqueId, untrack, type Accessor } from 'solid-js'
import { type JSX } from '@solidjs/web'

import { createOutcome } from './dialog-outcome'

/** What the popover creates a worktree in. */
type NewWorktreeTarget = Readonly<{
  projectName: string
  /** Bases to branch from; the first is the default ("From main"). */
  baseRefs: readonly string[]
  /** The prefilled branch name. */
  suggestedName: string
}>

export type NewWorktreeRequest = Readonly<{
  branchName: string
  baseRef: string
  startSession: boolean
}>

export type NewWorktreePopoverProps = {
  open: boolean
  onOpenChange: (open: boolean) => void
  /** Read once each time the popover opens; undefined renders nothing. */
  target: Accessor<NewWorktreeTarget | undefined>
  /** The anchoring control: a `PopoverTrigger` (or `PopoverAnchor`) the caller composes. */
  children: JSX.Element
  /** Resolves a failure message, or undefined on success (the popover then closes). */
  onSubmit: (request: NewWorktreeRequest) => Promise<string | undefined>
  /** A way out of a refusal the person can fix (authorizing the worktree folder). */
  recovery?: Accessor<
    { label: string; run: (request: NewWorktreeRequest) => Promise<string | undefined> } | undefined
  >
  placement?: 'bottom-start' | 'right-start'
}

export function NewWorktreePopover(props: NewWorktreePopoverProps) {
  // Read once per opening, so a sidebar refresh never resets what the person is typing.
  const opened = createMemo(() => (props.open ? untrack(props.target) : undefined))
  return (
    <Popover
      open={props.open}
      onOpenChange={props.onOpenChange}
      placement={props.placement ?? 'bottom-start'}
      gutter={4}
    >
      {props.children}
      <Show when={opened()} keyed>
        {(target) => <NewWorktreeForm {...props} target={target} />}
      </Show>
    </Popover>
  )
}

function NewWorktreeForm(
  props: Omit<NewWorktreePopoverProps, 'target' | 'children'> & { target: NewWorktreeTarget }
) {
  const [name, setName] = createSignal(untrack(() => props.target.suggestedName))
  const [baseRef, setBaseRef] = createSignal(untrack(() => props.target.baseRefs[0] ?? 'HEAD'))
  const [startSession, setStartSession] = createSignal(true)
  const [error, setError] = createSignal<string>()
  createNoticeToast(error, { key: 'new-worktree' })
  const [busy, setBusy] = createSignal(false)
  const land = createOutcome((failure) => {
    setBusy(false)
    if (failure) setError(failure)
    else props.onOpenChange(false)
  })
  const id = createUniqueId()
  const nameId = `dev-new-worktree-name-${id}`
  const baseId = `dev-new-worktree-base-${id}`
  let input: HTMLInputElement | undefined

  const request = (): NewWorktreeRequest => ({
    branchName: name().trim(),
    baseRef: baseRef(),
    startSession: startSession(),
  })
  const settle = (run: (value: NewWorktreeRequest) => Promise<string | undefined>) => {
    if (busy() || name().trim() === '') return
    setBusy(true)
    setError(undefined)
    void run(request()).then(land)
  }

  return (
    <PopoverContent
      hideArrow
      aria-label={`New worktree in ${props.target.projectName}`}
      onOpenAutoFocus={(event: Event) => {
        // The suggestion is selected so typing replaces it.
        event.preventDefault()
        input?.focus()
        input?.select()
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
        <Checkbox checked={startSession()} onChange={setStartSession} label="Start a session" />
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
