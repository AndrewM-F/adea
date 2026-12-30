/*
 * The composer of an open Roam session: what may be sent, with which model and in which folder, all
 * as Roam says it stands.
 */
import { createNoticeToast } from '@adea-ai/app-ui/lib/notify'
import type { RoamConversationTarget } from '@adea-ai/types/roam/conversation'
import { RoamError, type RoamConnection } from '@adea-ai/types/roam/core'
import type { RoamSessionAgent } from '@adea-ai/types/roam/sessions'
import {
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
} from '@adea-ai/ui/components/ui/dropdown-menu'
import { Dynamic } from '@solidjs/web'
import {
  createEffect,
  createMemo,
  createSignal,
  flush,
  For,
  Loading,
  Show,
  untrack,
} from 'solid-js'

import { createCommandScope } from './commands/command-scope'
import { offerSessionCommands, type SessionCommand } from './commands/session-commands'
import { ROAM_COMPOSER_ITEMS, type RoamComposerItem, type RoamAgentOps } from './areas'
import {
  draftAfterSend,
  returnedDraft,
  RoamComposer,
  type RoamMessage,
  type RoamUnanswered,
} from './conversation-composer'
import type { RoamConversationState } from './conversation-store'
import {
  modelOf,
  readRoamChoices,
  RoamFoldingPill,
  RoamModelControl,
  workspacePays,
} from './session-controls'
import { followRoamOp } from './session-follow'
import { roamFailure, runFailure, spendBlocked, spendWords } from './session-words'
import { conversationDraftKey, keptUnanswered, readDraft, watchDraft, writeDraft } from './unsent'
import { createRoamVoiceReply } from './voice'

/**
 * Beside a draft: its files, and what may have arrived already. A conversation keeps these while
 * its field is closed, for as long as the window is open, and anything still holding staged files
 * or a send in flight is never evicted. Once this bound is passed, only idle entries with nothing
 * staged are released, so flipping through empty sessions does not retain a state entry per id.
 */
export const ROAM_SESSION_COMPOSER_RETAIN_LIMIT = 16
const unanswered = new Map<string, RoamUnanswered>()
/** Mounted fields by conversation, so eviction never drops the state of a field still on screen. */
const unansweredActive = new Map<string, number>()
const unansweredIdle = (entry: RoamUnanswered) =>
  entry.sending !== true && (entry.waiting?.size ?? 0) === 0 && (entry.files?.length ?? 0) === 0

function boundUnanswered(keep: string) {
  if (unanswered.size <= ROAM_SESSION_COMPOSER_RETAIN_LIMIT) return
  for (const [key, entry] of unanswered) {
    if (unanswered.size <= ROAM_SESSION_COMPOSER_RETAIN_LIMIT) return
    if (key === keep || unansweredActive.has(key) || !unansweredIdle(entry)) continue
    unanswered.delete(key)
  }
}

const holdUnanswered = (key: string) => {
  unansweredActive.set(key, (unansweredActive.get(key) ?? 0) + 1)
  return () => {
    const left = (unansweredActive.get(key) ?? 1) - 1
    if (left > 0) unansweredActive.set(key, left)
    else unansweredActive.delete(key)
  }
}

const unansweredIn = (key: string): RoamUnanswered => {
  let kept = unanswered.get(key)
  if (kept) unanswered.delete(key)
  else kept = keptUnanswered(key)
  unanswered.set(key, kept)
  boundUnanswered(key)
  return kept
}

const releaseUnanswered = (key: string) => {
  const kept = unanswered.get(key)
  // Another mounted field of the same conversation may still hold its staged files locally.
  if (kept && unansweredIdle(kept) && (unansweredActive.get(key) ?? 0) <= 1) unanswered.delete(key)
}

/** Tests only: forgets the per-conversation composer state retained in this window. */
export function forgetRoamSessionComposerForTests(): void {
  unanswered.clear()
  unansweredActive.clear()
}

/** Tests only: the number of conversations whose composer state is still held. */
export function roamSessionComposerStateCountForTests(): number {
  return unanswered.size
}

export type RoamSessionComposerProps = Readonly<{
  roam: RoamConnection<RoamAgentOps>
  target: RoamConversationTarget
  state: RoamConversationState
  agent: RoamSessionAgent | undefined
  self: string | undefined
  items?: readonly RoamComposerItem[]
  /** The session's name, for its commands in the workspace search. */
  title?: string
  /** Words of a reply to answer; each new one goes into the draft once. */
  quote?: Readonly<{ text: string }>
}>

const quoted = (text: string) =>
  text
    .trim()
    .split('\n')
    .map((line) => `> ${line}`.trimEnd())
    .join('\n')

export function RoamSessionComposer(props: RoamSessionComposerProps) {
  const key = createMemo(() =>
    conversationDraftKey(props.target.session, props.target.conversation)
  )
  const draft = createMemo(() => watchDraft(key()))
  const [notice, setNotice] = createSignal<string>()
  createNoticeToast(notice, { key: 'roam-session-composer' })
  const attempt = async (doing: string, work: () => Promise<unknown>) => {
    setNotice(undefined)
    try {
      await work()
    } catch (error) {
      setNotice(roamFailure(error, doing))
    }
  }

  const choices = readRoamChoices(
    () => props.roam,
    () => props.target.session
  )
  const choice = followRoamOp(
    () => props.roam,
    'sessions.choice',
    () => ({ ...props.target })
  )
  const spend = followRoamOp(
    () => props.roam,
    'spend.watch',
    () => ({})
  )
  const session = createMemo(() => props.target.session)
  const roam = createMemo(() => props.roam)
  const command = createCommandScope(() => ({ roam: roam(), session: session() }))
  const maySend = createMemo(() => command({ tick: 'send' }))
  const mayStop = createMemo(() => command({ tick: 'stop' }).available)
  const location = () => {
    const { agent } = props
    if (!agent) return undefined
    const sub = [...agent.subagents, ...agent.archivedSubagents].find(
      ({ conversation }) => conversation === props.target.conversation
    )
    return (sub ? sub.location : agent.location) ?? undefined
  }
  const model = () => choice.value()?.model ?? undefined
  const sendRefused = () => {
    const send = maySend()
    return send.available ? undefined : send.reason
  }
  const blocked = () => {
    const ended = spend.ended()
    if (ended && ended !== true && ended.reason) return roamFailure(ended, 'send here')
    return (
      spendBlocked(spend.value(), !!model() && workspacePays(choices.models(), model())) ??
      (choice.value()?.archived
        ? 'This agent is archived. Restore it to write to it.'
        : undefined) ??
      (choice.value() && !model() ? 'Choose a model first.' : undefined) ??
      sendRefused()
    )
  }

  // Messages a stop took out of the queue go back into the draft of the window that stopped it.
  const taking = new Set<string>()
  /** Back in the draft although Roam's answer was lost: the row stays, and the words go back once. */
  const given = new Set<string>()
  let stopped: string | undefined
  const take = async (item: number) => {
    const { target, state } = props
    const at = key()
    const id = `${at}:${item}`
    const returned = state.returned?.find((each) => each.item === item)
    if (!returned || taking.has(id)) return
    taking.add(id)
    const give = () => writeDraft(at, returnedDraft(readDraft(at), returned))
    try {
      const { taken } = await props.roam.call('conversation.take', { ...target, item })
      if (taken && !given.has(id)) give()
      return taken
    } catch (error) {
      if (error instanceof RoamError && error.code === 'unavailable' && !given.has(id)) {
        given.add(id)
        give()
        return
      }
      setNotice(roamFailure(error, 'take this message back'))
    } finally {
      taking.delete(id)
    }
  }
  let takes: Promise<unknown> = Promise.resolve()
  createEffect(
    () => props.state.returned,
    (returned) => {
      if (stopped !== untrack(key)) return
      // One after the other and the last one first: each goes before the words that are there.
      for (const { item } of [...(returned ?? [])].toSorted((a, b) => b.item - a.item))
        takes = takes.then(() => take(item))
    }
  )

  // What went wrong while the person was here. A failure from before is in the transcript.
  let seen: string | undefined
  const failing = createMemo(
    () => {
      const { live, entries } = props.state
      if (!live) return undefined
      const last = entries.at(-1)
      const shown = last?.type === 'answer' && (last.stop === 'error' || last.stop === 'aborted')
      return {
        at: key(),
        failure: live.failure && !shown ? runFailure(live.failure) : undefined,
      }
    },
    // Every word of an answer changes the state; only a change here may touch the notice.
    { equals: (a, b) => a?.at === b?.at && a?.failure === b?.failure }
  )
  createEffect(failing, (now) => {
    if (!now) return
    const first = seen !== now.at
    seen = now.at
    setNotice(first ? undefined : now.failure)
  })

  const send = async (message: RoamMessage) => {
    stopped = undefined
    const at = key()
    const { text } = draft()
    await props.roam.call('conversation.send', {
      ...props.target,
      parts: message.parts,
      whenBusy: message.whenBusy,
      requestId: message.requestId,
    })
    // Also when the person went to another conversation meanwhile.
    if (!message.spoken) writeDraft(at, draftAfterSend(readDraft(at), text))
  }
  createEffect(
    () => props.quote,
    (quote) => {
      if (!quote) return
      const at = untrack(key)
      const now = readDraft(at)
      const text = [now.text.trimEnd(), quoted(quote.text)].filter(Boolean).join('\n\n')
      writeDraft(at, { ...now, text: `${text}\n\n` })
      // Once the field has the words, so that the caret stands after them.
      queueMicrotask(() => {
        flush()
        const field = document.getElementById(`composer-${at}`) as HTMLTextAreaElement | null
        field?.focus()
        field?.setSelectionRange(field.value.length, field.value.length)
      })
    }
  )

  const voiceReply = createMemo(() => {
    void key()
    return createRoamVoiceReply(() => props.state)
  })
  const stop = async () => {
    stopped = key()
    await props.roam.call('conversation.stop', { ...props.target })
  }
  const compact = () =>
    void attempt('summarize this conversation', () =>
      props.roam.call('conversation.compact', { ...props.target })
    )
  const compactions = () => props.state.live?.compactions ?? []
  const mayCompact = () =>
    props.state.may?.compact === true && compactions().length === 0 && blocked() === undefined
  offerSessionCommands(
    () => props.title ?? 'this session',
    () => {
      const offered: SessionCommand[] = []
      if (mayStop() && props.state.live?.working)
        offered.push({ id: 'stop', label: 'Stop the agent', run: () => void attempt('stop', stop) })
      if (mayCompact())
        offered.push({ id: 'compact', label: 'Summarize for the model', run: compact })
      return offered
    }
  )
  const configure = () => props.agent?.may.configure === true
  const usage = () => {
    const figures = props.state.figures
    const set = model()
    if (!figures || !set) return undefined
    const window = modelOf(choices.models(), set)?.contextWindow
    return {
      model: { providerId: set.provider, modelId: set.model },
      ...(figures.context === undefined ? {} : { used: figures.context }),
      ...(window ? { total: window } : {}),
      ...(figures.spent.cost > 0
        ? { cost: { amount: figures.spent.cost.toFixed(6), currency: 'USD' } }
        : {}),
    }
  }

  return (
    // Its own field for each conversation: files that were added to one never go with another.
    <Show when={key()} keyed>
      {(at) => (
        <RoamComposer
          roam={props.roam}
          conversationKey={at}
          unanswered={unansweredIn(at)}
          onUnansweredActive={() => holdUnanswered(at)}
          onUnansweredIdle={() => releaseUnanswered(at)}
          draft={draft()}
          onDraftChange={(next) => writeDraft(at, next)}
          onSend={send}
          onStop={mayStop() ? stop : undefined}
          voiceReply={voiceReply()}
          working={props.state.live?.working ?? false}
          blocked={blocked()}
          queue={props.state.queue}
          returned={props.state.returned}
          self={props.self}
          onWithdraw={(item) =>
            void attempt('take this message back', async () => {
              const { result } = await props.roam.call('conversation.withdraw', {
                ...props.target,
                item,
              })
              if (result === 'gone') setNotice('The agent already took this message.')
            })
          }
          onTake={(item) =>
            // The pressed button goes away with the message, which is in the field now.
            void take(item).then((taken) => {
              if (taken) document.getElementById(`composer-${at}`)?.focus()
            })
          }
          workspace={() => props.target.session}
          location={location}
          usage={usage()}
          menuItems={
            <>
              <Show when={spend.value()}>
                {(now) => (
                  <DropdownMenuGroup>
                    <DropdownMenuLabel>Your own key</DropdownMenuLabel>
                    <DropdownMenuItem disabled>
                      <span class="max-w-64 text-xs whitespace-normal">{spendWords(now())}</span>
                    </DropdownMenuItem>
                  </DropdownMenuGroup>
                )}
              </Show>
              <Show when={props.state.may?.compact}>
                <Show
                  when={compactions()[0]}
                  fallback={
                    <DropdownMenuItem disabled={blocked() !== undefined} onSelect={compact}>
                      Summarize for the model
                    </DropdownMenuItem>
                  }
                >
                  {(running) => (
                    <DropdownMenuItem
                      onSelect={() =>
                        void attempt('stop summarizing', () =>
                          props.roam.call('conversation.cancelCompaction', {
                            ...props.target,
                            task: running().task,
                          })
                        )
                      }
                    >
                      Stop summarizing
                    </DropdownMenuItem>
                  )}
                </Show>
              </Show>
            </>
          }
          controls={
            <>
              <RoamModelControl
                choices={choices}
                working={props.state.live?.working ?? false}
                value={model()}
                spend={spend.value()}
                onChange={
                  configure()
                    ? (next) =>
                        void attempt('change the model', () =>
                          props.roam.call('sessions.setModel', { ...props.target, model: next })
                        )
                    : undefined
                }
              />
              <RoamFoldingPill below={props.state.live?.working ? '47rem' : '36rem'}>
                <For each={props.items ?? ROAM_COMPOSER_ITEMS}>
                  {(item) => (
                    <Loading fallback={null}>
                      <Dynamic
                        component={item.component}
                        roam={props.roam}
                        session={props.target.session}
                        conversation={props.target.conversation}
                      />
                    </Loading>
                  )}
                </For>
              </RoamFoldingPill>
            </>
          }
        />
      )}
    </Show>
  )
}
