/*
 * Chat UI for an agent CLI that only runs in a terminal. A message is typed into the CLI as a
 * person would type it; the reply is read off the CLI's screen as it draws (tui-reply), so chat
 * shows it growing and says the CLI is working until its screen goes quiet. The turns are kept per
 * session for as long as the app runs, so moving between Agent TUI and Chat UI, or between
 * sessions, keeps them; the CLI's own scrollback stays the full record.
 */
import { createEffect, createRoot, onCleanup, untrack, type Accessor } from 'solid-js'

import { createCurrentSignal } from '../current-signal'
import type { TuiBridge, TuiScreen } from '../terminal/tui-bridge'
import { TUI_KEYS, tuiInputBytes, tuiReply, tuiScreenWorking, type TuiKey } from './model/tui-reply'

export type TuiTurn = Readonly<{
  id: string
  /** What the person sent. */
  text: string
  /** The CLI's reply so far, read off its screen. */
  reply: string
  state: 'working' | 'done'
  sentAt: string
  /** The screen as it stood when the message was sent: the reply is what changed since. */
  before: TuiScreen
}>

/** How long the screen stays still before the CLI counts as done. */
export const TUI_QUIET_MS = 1_500
/** A CLI that keeps redrawing (a clock, an animation) is done once its reply holds this long. */
export const TUI_REPLY_SETTLED_MS = 4_000
/** How long a message waits for the CLI to draw anything before chat stops saying it works. */
export const TUI_FIRST_OUTPUT_MS = 15_000
/** A CLI that just started is ready for its first message once its screen holds this long. */
export const TUI_READY_QUIET_MS = 800
/** A CLI whose start chat did not see draw is taken as ready after this long. */
export const TUI_READY_SILENT_MS = 3_000
/** The longest a first message waits for its CLI to start drawing. */
export const TUI_READY_MAX_MS = 20_000
/** Between the message and its Enter, so a CLI does not read the Enter as part of a paste. */
const SUBMIT_DELAY_MS = 40
const READ_COALESCE_MS = 80
const TICK_MS = 250

const store = createRoot(() => {
  const [turns, setTurns] = createCurrentSignal<ReadonlyMap<string, readonly TuiTurn[]>>(
    new Map(),
    {
      ownedWrite: true,
    }
  )
  return { turns, setTurns }
})

/** The turns Chat UI has with the CLI of `sessionKey`. Reactive. */
export function tuiTurns(sessionKey: string): readonly TuiTurn[] {
  return store.turns().get(sessionKey) ?? []
}

function updateTurns(
  sessionKey: string,
  change: (turns: readonly TuiTurn[]) => readonly TuiTurn[]
) {
  store.setTurns((current) =>
    new Map(current).set(sessionKey, change(current.get(sessionKey) ?? []))
  )
}

function updateLatest(sessionKey: string, change: (turn: TuiTurn) => TuiTurn) {
  updateTurns(sessionKey, (turns) => {
    const latest = turns.at(-1)
    return latest ? [...turns.slice(0, -1), change(latest)] : turns
  })
}

/**
 * First messages for sessions whose CLI is starting in a terminal, by runtime session id. A chat
 * launch of a CLI without a structured driver leaves its first message here instead of on the
 * launch, and chat types it in once the CLI is up, so the message and its reply are a chat turn.
 */
const pendingPrompts = new Map<string, string>()

export function queueTuiPrompt(runtimeSessionId: string, text: string): void {
  pendingPrompts.set(runtimeSessionId, text)
}

function takeTuiPrompt(runtimeSessionId: string): string | undefined {
  const text = pendingPrompts.get(runtimeSessionId)
  pendingPrompts.delete(runtimeSessionId)
  return text
}

/** Drops every session's turns and waiting first messages (tests). */
export function resetTuiTurns(): void {
  store.setTurns(new Map())
  pendingPrompts.clear()
}

export type TuiConversation = Readonly<{
  turns: Accessor<readonly TuiTurn[]>
  working: Accessor<boolean>
  send: (text: string) => Promise<void>
  /** Interrupts the CLI (Esc, as its own hint says). */
  stop: () => void
  /** Presses a key in the CLI (its menus and prompts). */
  press: (key: TuiKey) => void
}>

/**
 * Drives the CLI behind `bridge` for the session `sessionKey`. Call in a component: it follows the
 * screen while mounted, and a reply still being written when it mounts again goes on growing.
 */
export function createTuiConversation(options: {
  /** The runtime session, whose waiting first message (queueTuiPrompt) chat sends. */
  runtimeSessionId: Accessor<string>
  sessionKey: Accessor<string>
  bridge: Accessor<TuiBridge | undefined>
  now?: () => number
  randomId?: () => string
}): TuiConversation {
  const now = options.now ?? Date.now
  const randomId = options.randomId ?? (() => Math.random().toString(36).slice(2, 10))
  const turns = () => tuiTurns(options.sessionKey())
  const working = () => turns().at(-1)?.state === 'working'
  // What the newest working turn last saw: when the screen last changed, when its reply did,
  // and whether the CLI's interrupt hint showed.
  let lastChange = now()
  let lastReplyChange = now()
  let anyOutput = false
  let hint = false
  let readTimer: ReturnType<typeof setTimeout> | undefined
  // When the CLI last drew anything, for the first message's wait.
  let lastOutput: number | undefined

  const read = (finish = false) => {
    const key = untrack(options.sessionKey)
    const bridge = untrack(options.bridge)
    const latest = untrack(() => tuiTurns(key)).at(-1)
    if (!bridge || !latest) return
    const screen = bridge.screen()
    const reply = tuiReply(latest.before, screen, latest.text)
    hint = tuiScreenWorking(latest.before, screen)
    if (reply !== latest.reply) lastReplyChange = now()
    if (reply !== latest.reply || finish)
      updateLatest(key, (turn) => ({ ...turn, reply, ...(finish ? { state: 'done' } : {}) }))
  }

  createEffect(
    () => options.bridge(),
    (bridge) => {
      if (!bridge) return
      const unsubscribe = bridge.onChange(() => {
        lastChange = now()
        lastOutput = lastChange
        anyOutput = true
        if (readTimer === undefined)
          readTimer = setTimeout(() => {
            readTimer = undefined
            read()
          }, READ_COALESCE_MS)
      })
      return () => {
        unsubscribe()
        if (readTimer !== undefined) clearTimeout(readTimer)
        readTimer = undefined
      }
    }
  )

  // While a turn works, decide when it is done.
  createEffect(working, (active) => {
    if (!active) return
    const timer = setInterval(() => {
      const at = now()
      const quiet = at - lastChange >= TUI_QUIET_MS
      const settled = !hint && at - lastReplyChange >= TUI_REPLY_SETTLED_MS
      if (anyOutput ? (quiet && !hint) || settled : at - lastChange >= TUI_FIRST_OUTPUT_MS)
        read(true)
    }, TICK_MS)
    return () => clearInterval(timer)
  })
  onCleanup(() => {
    if (readTimer !== undefined) clearTimeout(readTimer)
  })

  const restartWatch = () => {
    lastChange = now()
    lastReplyChange = now()
    anyOutput = false
    hint = false
  }

  const send = async (text: string) => {
    const bridge = untrack(options.bridge)
    if (!bridge) throw new Error('The terminal this session runs in is not open.')
    const key = untrack(options.sessionKey)
    const before = bridge.screen()
    const bytes = tuiInputBytes(text, bridge.bracketedPaste())
    if (!bridge.write(bytes.body)) throw new Error('The terminal did not take the message.')
    await new Promise((resolve) => setTimeout(resolve, SUBMIT_DELAY_MS))
    // Before the Enter: a CLI can answer before the write returns.
    restartWatch()
    bridge.write(bytes.submit)
    updateTurns(key, (current) => [
      // A newer message ends the reply before it where it stands.
      ...current.map((turn) =>
        turn.state === 'working' ? { ...turn, state: 'done' as const } : turn
      ),
      {
        id: `tui-${randomId()}`,
        text,
        reply: '',
        state: 'working',
        sentAt: new Date(now()).toISOString(),
        before,
      },
    ])
  }

  const press = (key: TuiKey) => {
    const bridge = untrack(options.bridge)
    if (!bridge) return
    // A key answers the CLI's prompt: its reply goes on in the same turn.
    restartWatch()
    anyOutput = true
    if (!bridge.write(TUI_KEYS[key])) return
    if (untrack(turns).at(-1)?.state === 'done')
      updateLatest(untrack(options.sessionKey), (turn) => ({ ...turn, state: 'working' }))
  }

  // A first message waiting for this session goes in once the CLI has drawn and gone still.
  createEffect(
    () => (options.bridge() && turns().length === 0 ? options.runtimeSessionId() : undefined),
    (runtimeSessionId) => {
      if (!runtimeSessionId || !pendingPrompts.has(runtimeSessionId)) return
      const waitingSince = now()
      const timer = setInterval(() => {
        const at = now()
        // Drawn and still; a CLI seen drawing nothing yet gets a moment to start.
        const ready =
          lastOutput !== undefined
            ? at - lastOutput >= TUI_READY_QUIET_MS
            : at - waitingSince >= TUI_READY_SILENT_MS
        if (!ready && at - waitingSince < TUI_READY_MAX_MS) return
        clearInterval(timer)
        const text = takeTuiPrompt(runtimeSessionId)
        if (text) void send(text).catch(() => queueTuiPrompt(runtimeSessionId, text))
      }, TICK_MS)
      return () => clearInterval(timer)
    }
  )

  return { turns, working, send, stop: () => press('escape'), press }
}
