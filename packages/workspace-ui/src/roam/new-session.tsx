/*
 * A Roam session that is not made yet. Roam makes it when its first message is sent, or when a file
 * is added, because a file needs a place. One that never got a message is deleted again.
 */
import { OCTY_FACE_SRC } from '@adea-ai/app-ui/lib/octy'
import { RoamError } from '@adea-ai/types/roam/core'
import type { RoamConnection } from '@adea-ai/types/roam/core'
import type {
  RoamCreatedSession,
  RoamLocation,
  RoamModelChoice,
} from '@adea-ai/types/roam/sessions'
import type { RoamHostAction, RoamHostStatus } from '@adea-ai/types/roam/host'
import type { RoamSetupOps } from '@adea-ai/types/roam/setup'
import { ChatEmpty } from '@adea-ai/ui/components/composites/chat'
import { ConversationPane } from '@adea-ai/ui/components/conversation'
import { Button } from '@adea-ai/ui/components/ui/button'
import {
  createEffect,
  createMemo,
  createSignal,
  onCleanup,
  onSettled,
  Show,
  untrack,
} from 'solid-js'

import { ConversationHeader } from '../conversation-header'
import { settingsSectionHash } from '../settings-section'
import type { RoamAgentOps } from './areas'
import {
  draftAfterSend,
  messageParts,
  RoamComposer,
  type RoamDraft,
  type RoamMessage,
  type RoamUnanswered,
  wordsOf,
} from './conversation-composer'
import {
  firstModel,
  readRoamChoices,
  RoamFoldingPill,
  RoamLocationControl,
  RoamModelControl,
  workspacePays,
} from './session-controls'
import { followRoamHost, roamHostBlocked } from './host-status'
import { followRoamOp } from './session-follow'
import { roamFailure, spendBlocked } from './session-words'
import {
  keptUnanswered,
  newSessionDraftKey,
  readDraft,
  watchBegun,
  watchDraft,
  writeBegun,
  writeDraft,
} from './unsent'

const CONVERSATION = 'new'
const NEW_FOLDER = 'New empty folder'
/** A new session's folder is known as soon as Roam made it. */
const FOLDER_WAIT_MS = 30_000
/** How long a first message waits to hear which model new sessions start with. */
const DEFAULT_WAIT_MS = 10_000
/** The starts whose text is in the message. */
const added = new WeakSet<object>()

type Made = RoamCreatedSession & { location?: RoamLocation }
type Start = Readonly<{
  picked: ReturnType<typeof createSignal<RoamModelChoice | undefined>>
  folder: ReturnType<typeof createSignal<RoamLocation | undefined>>
  made: ReturnType<typeof createSignal<Made | undefined>>
  unanswered: RoamUnanswered
  /** Chosen after the session was asked for, by kind, until Roam took it. */
  chosen: Map<string, (made: RoamCreatedSession) => Promise<unknown>>
  state: {
    creating?: Promise<RoamCreatedSession>
    settling: Promise<unknown>
    /** The id of the first message once it was sent. */
    tried?: string
  }
}>
const newStart = (key: string): Start => ({
  picked: createSignal<RoamModelChoice>(),
  folder: createSignal<RoamLocation>(),
  made: createSignal<Made>(),
  unanswered: keptUnanswered(key),
  chosen: new Map(),
  state: { settling: Promise.resolve() },
})
/** The start a window that ended left: its first message was sent and may have arrived. Not once the
 * text is another, or had files, which ended with the window: that is a new message. */
const keptStart = (key: string): Start | undefined => {
  const kept = watchBegun(key)
  const same = wordsOf(CONVERSATION, messageParts(watchDraft(key), []))
  if (!kept || kept.last.words !== same) return undefined
  const { made, model, folder } = kept.begun
  return {
    picked: createSignal<RoamModelChoice | undefined>(model),
    folder: createSignal<RoamLocation | undefined>(folder),
    made: createSignal<Made | undefined>(made),
    unanswered: keptUnanswered(key),
    chosen: new Map(),
    state: {
      creating: Promise.resolve(made),
      settling: Promise.resolve(),
      tried: kept.last.id,
    },
  }
}
/** Starts whose first message was sent and not taken yet, as far as is known. Whoever leaves and comes
 * back goes on with the same session: in another one Roam would take the message a second time. */
const starts = new WeakMap<object, Start>()

/** The first folder Roam says the session works in. */
function folderOf(roam: RoamConnection<RoamAgentOps>, session: string): Promise<RoamLocation> {
  return new Promise((resolve, reject) => {
    const end = (settle: () => void) => {
      clearTimeout(timer)
      stop()
      settle()
    }
    const timer = setTimeout(() => end(() => reject(new RoamError('unavailable'))), FOLDER_WAIT_MS)
    const stop = roam.watch(
      'sessions.agent',
      { session },
      {
        onEvent: ({ location }) => {
          if (location) end(() => resolve(location))
        },
        onEnd: (error) => end(() => reject(error ?? new RoamError('unavailable'))),
      }
    )
  })
}

export function RoamNewSession(props: {
  roam: RoamConnection<RoamAgentOps>
  workspaceId: string
  /** This computer's Pi Roam, which may still have to be downloaded or started. */
  computer?: (action: RoamHostAction) => Promise<RoamHostStatus>
  /** Why it was opened: its text is added to the message once. */
  start?: Readonly<{ text?: string }>
  /** The first message was taken. */
  onMade: (made: RoamCreatedSession) => void
}) {
  const choices = readRoamChoices(
    () => props.roam,
    () => undefined
  )
  const spend = followRoamOp(
    () => props.roam,
    'spend.watch',
    () => ({})
  )
  const computer = followRoamHost(() => props.computer)
  const roam = untrack(() => props.roam)
  // As in a session, what was typed and not sent stays, also over a restart.
  const key = untrack(() => newSessionDraftKey(props.workspaceId))
  const draft = createMemo(() => watchDraft(key))
  const setDraft = (next: RoamDraft) => writeDraft(key, next)
  createEffect(
    () => props.start,
    (start) => {
      if (!start?.text || added.has(start)) return
      added.add(start)
      const { text, ...rest } = readDraft(key)
      setDraft({ ...rest, text: [text.trimEnd(), start.text].filter(Boolean).join('\n\n') })
    }
  )
  const resumed = starts.get(roam) ?? untrack(() => keptStart(key))
  const begun = resumed ?? newStart(key)
  const { chosen, unanswered, state } = begun
  const [picked, setPicked] = begun.picked
  const [folder, setFolder] = begun.folder
  const [made, setMade] = begun.made
  // The model new sessions start with, as chosen in Settings or on Home, and the connected providers.
  const setup = followRoamOp(
    () => props.roam as unknown as RoamConnection<RoamSetupOps>,
    'setup.status',
    () => ({})
  )
  const setupKnown = () => setup.value()?.ready === true || setup.ended() !== undefined
  const known = Promise.withResolvers<void>()
  createEffect(setupKnown, (now) => {
    if (now) known.resolve()
  })
  const model = (): RoamModelChoice | undefined => {
    if (picked()) return picked()
    const usual = setup.value()?.model
    // It is on the person's own account, so it is not used unasked where the workspace pays.
    if (usual?.offered && !setup.value()?.workspacePays) {
      const { provider, model: name, thinking } = usual
      return { provider, model: name, thinking }
    }
    return setupKnown() ? firstModel(choices.models()) : undefined
  }
  const machine = () =>
    choices
      .machines()
      ?.machines.find(({ access, agentsWork, ready }) => access === 'use' && agentsWork && ready)
      ?.id
  const noModel = () => choices.models()?.complete === true && setupKnown() && !model()
  const blocked = () => {
    const notYet = roamHostBlocked(computer())
    if (notYet) return notYet
    const ended = spend.ended()
    if (ended && ended !== true && ended.reason) return roamFailure(ended, 'start here')
    return (
      spendBlocked(spend.value(), !!model() && workspacePays(choices.models(), model())) ??
      (noModel() ? 'Pi Roam has no model to use yet. Add a provider first.' : undefined)
    )
  }
  const toConnect = () => noModel() && !spend.ended() && spendBlocked(spend.value()) === undefined
  // A provider is connected in Settings, over this page: its models are here when that closes.
  createEffect(
    () =>
      setup
        .value()
        ?.providers.map(({ provider }) => provider)
        .join('\u0000'),
    (now, before) => {
      if (before !== undefined && now !== undefined && now !== before) choices.reload()
    }
  )

  let left = false
  /** The next message makes a session of its own. */
  const forget = () => {
    state.creating = undefined
    state.tried = undefined
    chosen.clear()
    setMade(undefined)
    writeBegun(key, undefined)
  }
  const create = () => {
    if (state.creating) return state.creating
    const creating = (async () => {
      const waited = setTimeout(known.resolve, DEFAULT_WAIT_MS)
      await known.promise
      clearTimeout(waited)
      const set = untrack(model)
      const at = untrack(folder)
      const scratch = untrack(machine)
      const session = await props.roam.call('sessions.create', {
        ...(set ? { model: set } : {}),
        ...(at
          ? { location: { kind: 'folder' as const, ...at } }
          : scratch
            ? { location: { kind: 'scratch' as const, machine: scratch } }
            : {}),
      })
      setMade(session)
      return session
    })()
    state.creating = creating
    creating.catch(() => {
      state.creating = undefined
      chosen.clear()
    })
    return creating
  }
  const settle = () => {
    state.settling = state.settling
      .catch(() => {})
      .then(async () => {
        const session = await state.creating
        if (!session) return
        for (const [kind, work] of chosen) {
          await work(session)
          if (chosen.get(kind) === work) chosen.delete(kind)
        }
      })
    state.settling.catch(() => {})
    return state.settling
  }
  const change = (kind: string, work: (made: RoamCreatedSession) => Promise<unknown>) => {
    // Before that it goes with the session when it is made.
    if (!state.creating) return
    chosen.set(kind, work)
    void settle()
  }

  const send = async (message: RoamMessage) => {
    const { text } = untrack(draft)
    // Other words than the ones that may have arrived begin another conversation. Files stay with the
    // session they went to.
    const files = message.parts.some(
      (part) => typeof part !== 'string' && part.type === 'pi.files.file'
    )
    if (resumed && state.tried && state.tried !== message.requestId && !files) forget()
    state.tried = message.requestId
    starts.set(roam, begun)
    const session = await create()
    // What Roam did not take is asked for again: a first message never runs with another choice.
    await settle()
    const set = untrack(model)
    const at = untrack(folder)
    writeBegun(key, {
      made: untrack(made) ?? session,
      ...(set ? { model: set } : {}),
      ...(at ? { folder: at } : {}),
    })
    await roam
      .call('conversation.send', {
        session: session.session,
        conversation: session.conversation,
        parts: message.parts,
        whenBusy: message.whenBusy,
        requestId: message.requestId,
      })
      .catch((error: unknown) => {
        // Deleted since, from the list: the next press makes another.
        if (error instanceof RoamError && error.code === 'not_found') forget()
        throw error
      })
    starts.delete(roam)
    forget()
    setPicked(undefined)
    setFolder(undefined)
    // Here, not in the message field: that is gone once the conversation opens or the person left.
    setDraft(draftAfterSend(readDraft(key), text))
    // The person may be in another conversation by now.
    if (!left) props.onMade({ session: session.session, conversation: session.conversation })
  }
  onCleanup(() => {
    left = true
    // After a send without an answer it may hold the message, so it stays.
    if (!state.tried)
      state.creating
        ?.then(({ session }) => roam.call('sessions.remove', { session }))
        .catch(() => {})
  })
  let pane: HTMLElement | undefined
  onSettled(() => pane?.querySelector('textarea')?.focus())
  return (
    <ConversationPane
      ref={(element: HTMLElement) => {
        pane = element
      }}
      data-roam-new-session=""
      aria-label="New conversation"
      gutter
      header={
        <ConversationHeader
          headingAs="h2"
          avatarSrc={OCTY_FACE_SRC}
          title="New conversation"
          subtitle="Octy"
        />
      }
      composer={
        <RoamComposer
          roam={props.roam}
          conversationKey={CONVERSATION}
          draft={draft()}
          onDraftChange={setDraft}
          unanswered={unanswered}
          onSend={send}
          working={false}
          blocked={blocked()}
          workspace={() => made()?.session}
          location={() => made()?.location ?? folder()}
          beforeFiles={async () => {
            const session = await create()
            if (untrack(made)?.location) return
            const location = await folderOf(props.roam, session.session)
            setMade((now) => now && { ...now, location })
          }}
          controls={
            <>
              <RoamModelControl
                choices={choices}
                value={model()}
                spend={spend.value()}
                onChange={(next) => {
                  setPicked(next)
                  change('model', ({ session, conversation }) =>
                    props.roam.call('sessions.setModel', { session, conversation, model: next })
                  )
                }}
              />
              <RoamFoldingPill below="36rem">
                <RoamLocationControl
                  roam={props.roam}
                  choices={choices}
                  value={made()?.location ?? folder()}
                  none={NEW_FOLDER}
                  onNone={made() ? undefined : () => setFolder(undefined)}
                  onChange={(next) => {
                    setFolder(next)
                    setMade((now) => now && { ...now, location: next })
                    change('folder', ({ session, conversation }) =>
                      props.roam.call('sessions.moveLocation', {
                        session,
                        conversation,
                        location: next,
                      })
                    )
                  }}
                />
              </RoamFoldingPill>
            </>
          }
        />
      }
    >
      <ChatEmpty
        title="What should the agent do?"
        description="It works in a new empty folder unless you choose one below."
        suggestions={
          <Show
            when={computer()?.state === 'failed'}
            fallback={
              <Show when={toConnect()}>
                <Button as="a" href={settingsSectionHash('machine-providers')} size="sm">
                  Connect a provider
                </Button>
              </Show>
            }
          >
            <Button as="a" href={settingsSectionHash('machines')} size="sm">
              Open Machines
            </Button>
          </Show>
        }
      />
    </ConversationPane>
  )
}
