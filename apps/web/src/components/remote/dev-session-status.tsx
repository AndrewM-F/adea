import { createNoticeToast } from '@adea-ai/app-ui/lib/notify'
// What a remote Dev session looks like in a list and what a machine's refusal says, shared by
// Machines, a machine's page and the session itself (adea#407).
import { createSignal, onCleanup, Show } from 'solid-js'
import { SquareTerminal } from '@lucide/solid'
import { HarnessMark } from '@adea-ai/dev-view/harness-mark'
import { StatusChip, type StatusTone } from '@adea-ai/ui/components/ui/status-chip'

import { RemoteDevError, type RemoteDevSession } from '../../lib/remote-dev'
import { remoteDevSessionHref } from '../../lib/remote-dev-link'
import { LinkRow } from './link-row'

const LIFECYCLE: Record<RemoteDevSession['lifecycle'], { tone: StatusTone; label: string }> = {
  preparing: { tone: 'pending', label: 'Starting' },
  ready: { tone: 'neutral', label: 'Ready' },
  active: { tone: 'success', label: 'Running' },
  disconnected: { tone: 'warning', label: 'Disconnected' },
  completed: { tone: 'neutral', label: 'Done' },
  failed: { tone: 'danger', label: 'Failed' },
  cancelled: { tone: 'neutral', label: 'Stopped' },
}

const NEED: Record<NonNullable<RemoteDevSession['need']>, string> = {
  permission: 'Needs permission',
  question: 'Has a question',
  auth: 'Needs sign-in',
  blocked: 'Needs you',
}

/** What a session's chip says: a need first, then whether its program works, then its lifecycle. */
export function sessionChip(session: RemoteDevSession): { tone: StatusTone; label: string } {
  if (session.need) return { tone: 'warning', label: NEED[session.need] }
  if (session.working) return { tone: 'success', label: 'Working' }
  return LIFECYCLE[session.lifecycle]
}

/** Programs whose own name for themselves is not the one Adea shows, by that name. */
const APPS: Readonly<Record<string, Readonly<{ mark: string; name: string }>>> = {
  claude: { mark: 'claude-code', name: 'Claude Code' },
  'claude-code': { mark: 'claude-code', name: 'Claude Code' },
  codex: { mark: 'codex', name: 'Codex' },
  pi: { mark: 'pi', name: 'Pi' },
  opencode: { mark: 'opencode', name: 'OpenCode' },
  gemini: { mark: 'gemini', name: 'Gemini' },
  agy: { mark: 'antigravity', name: 'Antigravity' },
  antigravity: { mark: 'antigravity', name: 'Antigravity' },
}

export const sessionAgentName = (session: Pick<RemoteDevSession, 'app'>) =>
  session.app ? (APPS[session.app]?.name ?? session.app) : undefined

function SessionMark(props: { session: Pick<RemoteDevSession, 'app'>; class?: string }) {
  return (
    <Show when={props.session.app} fallback={<SquareTerminal aria-hidden="true" />}>
      {(app) => (
        <HarnessMark harnessId={APPS[app()]?.mark ?? app()} class={props.class ?? 'size-5'} />
      )}
    </Show>
  )
}

/** One session in a list. `machineName` shows where it runs when the list spans machines. */
export function SessionRow(props: {
  workspaceId: string
  machineId: string
  machineName?: string
  session: RemoteDevSession
}) {
  return (
    <LinkRow
      to={remoteDevSessionHref({
        workspaceId: props.workspaceId,
        machineId: props.machineId,
        sessionId: props.session.id,
      })}
      icon={<SessionMark session={props.session} />}
      title={props.session.title}
      description={
        props.session.needMessage ??
        ([props.machineName, props.session.branch].filter(Boolean).join(' · ') || undefined)
      }
      trailing={<StatusChip {...sessionChip(props.session)} />}
    />
  )
}

/** A refusal in the person's words: a session or queue that moved on says to look again. */
export function refusalText(error: unknown, fallback: string): string {
  const code = error instanceof RemoteDevError ? error.code : undefined
  if (code === 'stale_generation') return 'The session changed since this was read. Look again.'
  if (code === 'stale_version') return 'This changed since it was read. Look again.'
  if (code === 'already_completed') return 'That was already answered or has expired.'
  // Only what a machine said is written for a person; a failed request or a bad answer is not.
  return error instanceof RemoteDevError ? error.message : fallback
}

/** One thing the person started: whether it runs. A failure says why in a toast. */
export function useAction(fallback: string, key: string) {
  const [busy, setBusy] = createSignal(false)
  const [failed, setFailed] = createSignal<string>()
  createNoticeToast(failed, { key })
  let alive = true
  onCleanup(() => (alive = false))
  /** Runs `work` unless one is already running; false when it did not run or failed. */
  const run = async (work: () => Promise<void>): Promise<boolean> => {
    if (busy()) return false
    setBusy(true)
    setFailed(undefined)
    try {
      await work()
      return true
    } catch (error) {
      if (alive) setFailed(refusalText(error, fallback))
      return false
    } finally {
      if (alive) setBusy(false)
    }
  }
  return { busy, run }
}
