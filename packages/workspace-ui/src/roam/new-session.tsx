/*
 * A Roam session that is not made yet. Roam makes it when its first message is sent, or when a file
 * is added, because a file needs a place. One that never got a message is deleted again.
 */
import { RoamError } from '@adea-ai/types/roam/core'
import type { RoamConnection } from '@adea-ai/types/roam/core'
import type {
  RoamCreatedSession,
  RoamLocation,
  RoamModelChoice,
} from '@adea-ai/types/roam/sessions'
import type { RoamSetupOps } from '@adea-ai/types/roam/setup'
import { ChatEmpty, ChatHeader } from '@adea-ai/ui/components/composites/chat'
import { ConversationPane } from '@adea-ai/ui/components/conversation'
import { Button } from '@adea-ai/ui/components/ui/button'
import { createEffect, createSignal, onCleanup, onSettled, Show, untrack } from 'solid-js'

import { settingsSectionHash } from '../settings-section'
import type { RoamAgentOps } from './areas'
import {
  EMPTY_DRAFT,
  RoamComposer,
  type RoamDraft,
  type RoamMessage,
} from './conversation-composer'
import {
  firstModel,
  readRoamChoices,
  RoamFoldingPill,
  RoamLocationControl,
  RoamModelControl,
} from './session-controls'
import { followRoamOp } from './session-follow'
import { roamFailure, spendBlocked } from './session-words'

const NEW_FOLDER = 'New empty folder'
/** A new session's folder is known as soon as Roam made it. */
const FOLDER_WAIT_MS = 30_000
/** How long a first message waits to hear which model new sessions start with. */
const DEFAULT_WAIT_MS = 10_000
/** What was typed and not sent. As in a session, it stays while the window is open. */
const drafts = new WeakMap<object, ReturnType<typeof createSignal<RoamDraft>>>()
/** The starts whose text is in it. */
const added = new WeakSet<object>()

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
  const roam = untrack(() => props.roam)
  const own = drafts.get(roam) ?? createSignal<RoamDraft>(EMPTY_DRAFT)
  drafts.set(roam, own)
  const [draft, setDraft] = own
  createEffect(
    () => props.start,
    (start) => {
      if (!start?.text || added.has(start)) return
      added.add(start)
      const { text, ...rest } = untrack(draft)
      setDraft({ ...rest, text: [text.trimEnd(), start.text].filter(Boolean).join('\n\n') })
    }
  )
  const [picked, setPicked] = createSignal<RoamModelChoice>()
  const [folder, setFolder] = createSignal<RoamLocation>()
  const [made, setMade] = createSignal<RoamCreatedSession & { location?: RoamLocation }>()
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
    if (usual?.offered) {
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
    const ended = spend.ended()
    if (ended && ended !== true && ended.reason) return roamFailure(ended, 'start here')
    return (
      spendBlocked(spend.value()) ??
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

  let creating: Promise<RoamCreatedSession> | undefined
  /** Chosen after the session was asked for, by kind, until Roam took it. */
  const chosen = new Map<string, (made: RoamCreatedSession) => Promise<unknown>>()
  let settling: Promise<unknown> = Promise.resolve()
  let left = false
  let sent = false
  let tried = false
  const create = () => {
    creating ??= (async () => {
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
    creating.catch(() => {
      creating = undefined
      chosen.clear()
    })
    return creating
  }
  const settle = () => {
    settling = settling
      .catch(() => {})
      .then(async () => {
        const session = await creating
        if (!session) return
        for (const [kind, work] of chosen) {
          await work(session)
          if (chosen.get(kind) === work) chosen.delete(kind)
        }
      })
    settling.catch(() => {})
    return settling
  }
  const change = (kind: string, work: (made: RoamCreatedSession) => Promise<unknown>) => {
    // Before that it goes with the session when it is made.
    if (!creating) return
    chosen.set(kind, work)
    void settle()
  }

  const send = async (message: RoamMessage) => {
    const { text } = untrack(draft)
    const session = await create()
    // What Roam did not take is asked for again: a first message never runs with another choice.
    await settle()
    await props.roam.call('conversation.send', {
      session: session.session,
      conversation: session.conversation,
      ...message,
    })
    sent = true
    // Here, not in the message field: that is gone once the conversation opens or the person left.
    if (untrack(draft).text === text) setDraft(EMPTY_DRAFT)
    // The person may be in another conversation by now.
    if (!left) props.onMade({ session: session.session, conversation: session.conversation })
  }
  onCleanup(() => {
    left = true
    // After a send without an answer it may hold the message, so it stays.
    if (!sent && !tried)
      creating?.then(({ session }) => roam.call('sessions.remove', { session })).catch(() => {})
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
      header={<ChatHeader title="New conversation" />}
      composer={
        <RoamComposer
          roam={props.roam}
          conversationKey="new"
          draft={draft()}
          onDraftChange={setDraft}
          onSend={async (message) => {
            tried = true
            await send(message)
          }}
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
          <Show when={toConnect()}>
            <Button as="a" href={settingsSectionHash('machine-providers')} size="sm">
              Connect a provider
            </Button>
          </Show>
        }
      />
    </ConversationPane>
  )
}
