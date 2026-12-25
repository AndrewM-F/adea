/*
 * Chat's entry points for Switch agent/model, Fork from turn (adea#399) and Compare agents
 * (adea#402), and the continuity marker on a conversation that a switch or fork made. The dialogs
 * themselves load on first use. Nothing is offered unless the host supplies this machine's agents.
 */
import type { RuntimeEvent } from '@adea-ai/types/dev-runtime'
import { modelDisplayName } from '@adea-ai/types/model-providers'
import { Button } from '@adea-ai/ui/components/ui/button'
import { createMemo, createSignal, Loading, onCleanup, Show } from 'solid-js'
import { lazy } from '@adea-ai/app-ui/lib/lazy-surface'
import { type JSX } from '@solidjs/web'

import type { DevRuntimeService } from '../platform'
import type { AgentChoices } from './model/agent-switch'
import type { ChatConversationModel } from './model/index'
import {
  sessionLineageStore,
  type LineageAgent,
  type LineageTransition,
} from './model/session-lineage'
import type { ChatConversation } from './model/types'

const AgentSwitchDialog = lazy(
  () => import('./agent-switch-dialog').then((module) => ({ default: module.AgentSwitchDialog })),
  { dismiss: (props) => props.onClose() }
)
const ComparisonDialog = lazy(
  () => import('./comparison-dialog').then((module) => ({ default: module.ComparisonDialog })),
  { dismiss: (props) => props.onClose() }
)

/** What the host supplies for switching, forking and comparing. */
export type AgentActionsHost = Readonly<{
  /** This machine's installed agents and the profile new sessions run as. */
  agentChoices?: () => Promise<AgentChoices>
  /** The runtime the worktree reads and creates go through. */
  runtime?: DevRuntimeService
  /** Another conversation (a switch's, a fork's, a candidate's, an original) should be shown. */
  onOpenConversation?: (conversation: ChatConversation) => void
  /**
   * This conversation moved to a new generation under a switch (its agent was stopped): the host
   * shows it as it now is, so the chat follows the session instead of reading as replaced.
   */
  onConversationChanged?: (conversation: ChatConversation) => void
}>

type Model = Partial<
  Pick<ChatConversationModel, 'create' | 'relaunch' | 'cancel' | 'runs' | 'attach' | 'archive'>
>

type Dialog =
  | Readonly<{ kind: 'switch' }>
  | Readonly<{ kind: 'fork'; turnId: string }>
  | Readonly<{ kind: 'compare' }>

export function createAgentActions(input: {
  host: () => AgentActionsHost
  model: () => Model | undefined
  conversation: () => ChatConversation
  events: () => readonly RuntimeEvent[]
  historyComplete: () => boolean
  draft: () => string
  /** A pane's own agent beside the session's: its chat does not switch the session's agent. */
  paneChat: () => boolean
}) {
  const journal = sessionLineageStore()
  const [version, setVersion] = createSignal(0)
  onCleanup(journal.subscribe(() => setVersion((value) => value + 1)))
  const [dialog, setDialog] = createSignal<Dialog>()
  // A switch is stopping this conversation's agent: its stream ending on a newer generation is
  // expected, not news (adea#399).
  const [moving, setMoving] = createSignal(false)

  const ready = () => {
    const model = input.model()
    const host = input.host()
    return model?.create &&
      model.relaunch &&
      model.cancel &&
      model.runs &&
      model.attach &&
      host.agentChoices &&
      host.runtime
      ? { model: model as Required<Model>, choices: host.agentChoices, runtime: host.runtime }
      : undefined
  }
  const available = () =>
    ready() !== undefined && !input.conversation().archived && !input.paneChat()

  const origin = createMemo((): LineageTransition | undefined => {
    void version()
    const current = input.conversation()
    return journal.originOf(current.scope, current.runtimeSessionId)
  })

  const open = (conversation: ChatConversation) => input.host().onOpenConversation?.(conversation)

  const header = (): JSX.Element => (
    <>
      {openOriginal()}
      <Show when={available()}>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          data-chat-switch-agent=""
          onClick={() => setDialog({ kind: 'switch' })}
        >
          Switch agent
        </Button>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          data-chat-compare=""
          onClick={() => setDialog({ kind: 'compare' })}
        >
          Compare
        </Button>
      </Show>
    </>
  )

  // Where this session came from is a fact about the conversation, not news: it is the header's
  // subtitle, and the way back to the original is a header action.
  const subtitle = (): JSX.Element => (
    <Show when={origin()}>
      {(entry) => (
        <span
          data-chat-continuity={entry().continuity}
          title={`${lineageWords(entry())}. ${continuityDescription(entry())}`}
        >
          {lineageWords(entry())} · {continuityDescription(entry())}
        </span>
      )}
    </Show>
  )
  const openOriginal = (): JSX.Element => (
    <Show
      when={
        origin() && input.model()?.attach && input.host().onOpenConversation ? origin() : undefined
      }
    >
      {(entry) => (
        <Button
          type="button"
          variant="ghost"
          size="sm"
          onClick={() => {
            const attach = input.model()?.attach
            if (attach) void attach(entry().sourceSessionId).then(open, () => undefined)
          }}
        >
          Open original
        </Button>
      )}
    </Show>
  )

  const close = () => setDialog(undefined)
  const dialogs = (): JSX.Element => (
    <Show when={dialog() ? ready() : undefined}>
      {(supplied) => {
        const deps = supplied()
        const current = dialog()!
        return (
          <Loading fallback={null}>
            <Show
              when={current.kind !== 'compare'}
              fallback={
                <ComparisonDialog
                  conversation={input.conversation()}
                  initialBrief={comparisonBriefFrom(input.draft(), input.events())}
                  model={deps.model}
                  runtime={deps.runtime}
                  choices={deps.choices}
                  journal={journal}
                  onOpen={open}
                  onClose={close}
                />
              }
            >
              <AgentSwitchDialog
                mode={current.kind === 'fork' ? 'fork' : 'switch'}
                {...(current.kind === 'fork' ? { forkTurnId: current.turnId } : {})}
                conversation={input.conversation()}
                events={input.events()}
                historyComplete={input.historyComplete()}
                model={deps.model}
                runtime={deps.runtime}
                choices={deps.choices}
                journal={journal}
                onDone={open}
                onSourceMoving={setMoving}
                onSourceChanged={(changed) => input.host().onConversationChanged?.(changed)}
                onClose={close}
              />
            </Show>
          </Loading>
        )
      }}
    </Show>
  )

  return {
    available,
    header,
    subtitle,
    dialogs,
    /** A switch is moving this conversation to a new generation. */
    moving,
    forkFromTurn: (turnId: string) => setDialog({ kind: 'fork', turnId }),
  }
}

function lineageWords(entry: LineageTransition): string {
  return entry.mode === 'fork'
    ? `Forked from “${entry.sourceTitle}”${entry.forkTurnNumber ? ` at turn ${entry.forkTurnNumber}` : ''}`
    : `Continued from “${entry.sourceTitle}”`
}

/** An agent and the model it was given, by the names people know them by. */
function agentWords(agent: LineageAgent): string {
  const model = agent.modelName ?? (agent.modelId ? modelDisplayName(agent.modelId) : undefined)
  return model ? `${agent.harness} · ${model}` : agent.harness
}

function continuityDescription(entry: LineageTransition): string {
  const target = agentWords(entry.targetAgent)
  const source = entry.sourceAgent ? agentWords(entry.sourceAgent) : 'another agent'
  if (entry.continuity === 'native_resume') return `${target} reopened the same conversation.`
  const counts =
    entry.includedTurns !== undefined && entry.consideredTurns !== undefined
      ? ` It carried ${entry.includedTurns} of ${entry.consideredTurns} turns as a summary`
      : ' It carried a summary'
  const omitted = entry.omitted?.length
    ? `; left out: ${entry.omitted.map((item) => item.label.toLowerCase()).join(', ')}.`
    : '.'
  return `Context handoff from ${source} to ${target}, not the original transcript.${counts}${omitted}`
}

/** The task a new comparison starts with: the draft, else the newest prompt in the window. */
function comparisonBriefFrom(draft: string, events: readonly RuntimeEvent[]): string {
  if (draft.trim() !== '') return draft
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index]!
    if (event.kind !== 'turn.user_input') continue
    const text = (event.payload as { text?: unknown } | null)?.text
    if (typeof text === 'string' && text.trim() !== '') return text
  }
  return ''
}
