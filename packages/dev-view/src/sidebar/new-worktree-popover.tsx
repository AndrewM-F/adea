/*
 * The sidebar's New worktree popover (Worktrees ON): a branch name prefilled with a suggestion and
 * selected on open, the base it branches from, and whether to start a session on it. Enter creates;
 * Escape closes. The trigger is the caller's `PopoverTrigger`, so the popover anchors to whichever
 * control opened it (the "New worktree" row or a project's button).
 */
import { Checkbox } from '@adea-ai/ui/components/ui/checkbox'
import { Popover } from '@adea-ai/ui/components/ui/popover'
import { lazy } from '@adea-ai/app-ui/lib/lazy-surface'
import { Loading, Show, createMemo, createSignal, untrack, type Accessor } from 'solid-js'
import { type JSX } from '@solidjs/web'

const NewWorktreeForm = lazy(() =>
  import('./new-worktree-form').then((module) => ({ default: module.NewWorktreeForm }))
)

/** What the popover creates a worktree in. */
export type NewWorktreeTarget = Readonly<{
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
        {(target) => {
          const [startSession, setStartSession] = createSignal(true)
          return (
            <Loading>
              <NewWorktreeForm {...props} target={target} startSession={startSession()}>
                <Checkbox
                  checked={startSession()}
                  onChange={setStartSession}
                  label="Start a session"
                />
              </NewWorktreeForm>
            </Loading>
          )
        }}
      </Show>
    </Popover>
  )
}
