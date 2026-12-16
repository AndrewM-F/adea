// A sleeping session's state (adea#394) as a toast over its panes, so the panes never move: while
// its agent wakes, that it is asleep (a session put to sleep while on screen wakes only when
// asked), or why the conversation could not reopen, with the person's choices: try again, or
// start a new conversation in the same session. Wake and Try again are also the session's Wake in
// the sidebar and its tab menu. Nothing is started without the person's choice after a failure;
// the session's history, worktree and other terminals are kept either way. Loaded on first use.
import { Button } from '@adea-ai/ui/components/ui/button'
import { toast } from '@adea-ai/ui/components/ui/toast'
import { createEffect, createMemo, onCleanup, untrack } from 'solid-js'

export type SessionWakeState =
  | Readonly<{ kind: 'asleep' }>
  | Readonly<{ kind: 'waking' }>
  | Readonly<{ kind: 'failed'; message: string }>

export const sessionWakeCopy = {
  asleep: 'This session is asleep',
  asleepDetail:
    'Its agent was stopped to free memory. Its conversation, worktree and other terminals are kept.',
  waking: 'Resuming the agent’s conversation…',
  failed: 'The agent could not reopen its conversation',
  failedDetail: 'The session’s history and worktree are kept. Nothing was started.',
} as const

export function SessionWakeNotice(props: {
  state: SessionWakeState
  onWake: () => void
  onStartFresh: () => void
}) {
  let shown: number | undefined
  const take = () => {
    if (shown !== undefined) toast.dismiss(shown)
    shown = undefined
  }
  // One toast per state; a new state replaces the one shown before.
  const key = createMemo(() =>
    props.state.kind === 'failed' ? `failed:${props.state.message}` : props.state.kind
  )
  createEffect(key, () => {
    take()
    const state = untrack(() => props.state)
    if (state.kind === 'waking') {
      shown = toast.info(sessionWakeCopy.waking)
      return
    }
    if (state.kind === 'asleep') {
      shown = toast.show({
        title: sessionWakeCopy.asleep,
        description: sessionWakeCopy.asleepDetail,
        tone: 'info',
        persistent: true,
        action: () => (
          <Button type="button" size="sm" variant="outline" onClick={() => props.onWake()}>
            Wake
          </Button>
        ),
      })
      return
    }
    shown = toast.show({
      title: sessionWakeCopy.failed,
      description: `${state.message} ${sessionWakeCopy.failedDetail}`,
      tone: 'destructive',
      persistent: true,
      action: () => (
        <>
          <Button type="button" size="sm" variant="outline" onClick={() => props.onWake()}>
            Try again
          </Button>
          <Button type="button" size="sm" variant="outline" onClick={() => props.onStartFresh()}>
            Start a new conversation
          </Button>
        </>
      ),
    })
  })
  onCleanup(take)
  return null
}
