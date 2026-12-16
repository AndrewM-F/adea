// Shown over a sleeping session's panes (adea#394): while its agent wakes, that it is asleep (a
// session put to sleep while on screen wakes only when asked), or why the conversation could not
// reopen, with the person's choices: try again, or start a new conversation in the same session.
// Nothing is started without the person's choice after a failure; the session's history, worktree
// and other terminals are kept either way. Loaded on first use.
import { Alert, AlertAction, AlertDescription, AlertTitle } from '@adea-ai/ui/components/ui/alert'
import { Button } from '@adea-ai/ui/components/ui/button'
import { Spinner } from '@adea-ai/ui/components/ui/spinner'
import { Match, Switch } from 'solid-js'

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
  return (
    <div class="p-3" data-dev-session-wake={props.state.kind}>
      <Switch>
        <Match when={props.state.kind === 'waking'}>
          <Alert role="status" variant="info" icon={<Spinner size="inline" label={false} />}>
            <AlertTitle>{sessionWakeCopy.waking}</AlertTitle>
          </Alert>
        </Match>
        <Match when={props.state.kind === 'asleep'}>
          <Alert role="status" variant="info">
            <AlertTitle>{sessionWakeCopy.asleep}</AlertTitle>
            <AlertDescription>{sessionWakeCopy.asleepDetail}</AlertDescription>
            <AlertAction>
              <Button type="button" size="xs" variant="outline" onClick={() => props.onWake()}>
                Wake
              </Button>
            </AlertAction>
          </Alert>
        </Match>
        <Match when={props.state.kind === 'failed' ? props.state : undefined}>
          {(failed) => (
            <Alert role="alert" variant="destructive">
              <AlertTitle>{sessionWakeCopy.failed}</AlertTitle>
              <AlertDescription>
                {failed().message} {sessionWakeCopy.failedDetail}
              </AlertDescription>
              <AlertAction>
                <Button type="button" size="xs" variant="outline" onClick={() => props.onWake()}>
                  Try again
                </Button>
                <Button
                  type="button"
                  size="xs"
                  variant="outline"
                  onClick={() => props.onStartFresh()}
                >
                  Start a new conversation
                </Button>
              </AlertAction>
            </Alert>
          )}
        </Match>
      </Switch>
    </div>
  )
}
