/*
 * Chat UI for an agent CLI that only runs in a terminal. A message is typed into the CLI as a
 * person would type it; the reply is read off the CLI's screen as it draws (tui-reply), so chat
 * shows it growing and says the CLI is working until its screen goes quiet. The turns are kept per
 * session for as long as the app runs, so moving between Agent TUI and Chat UI, or between
 * sessions, keeps them; the CLI's own scrollback stays the full record.
 */
import { createEffect, createRoot, onCleanup, untrack, type Accessor } from 'solid-js'

import { createCurrentSignal } from '../current-signal'
import type { TuiBridge } from '../terminal/tui-bridge'
import type { TuiScreen } from '../terminal/tui-screen'
import {
  firstMessageWaits,
  keepLaunchText,
  launchText,
  queueTuiPrompt,
  resetFirstMessages,
  takeTuiPrompt,
  tuiPromptWaits,
} from './first-message'
import {
  TUI_KEYS,
  tuiInputBytes,
  tuiReply,
  tuiScreenText,
  tuiScreenWorking,
  tuiShowsTyped,
  type TuiKey,
} from './model/tui-reply'

export type TuiTurn = Readonly<{
  id: string
  /** What the person sent. */
  text: string
  /** The CLI's reply so far, read off its screen. */
  reply: string
  state: 'working' | 'done'
  /**
   * The message never showed in the CLI, so Enter was not pressed: the CLI is busy with its own
   * question (a menu, a trust prompt), which the reply shows for the keys to answer.
   */
  unsent?: boolean
  sentAt: string
  /**
   * The screen as it stood when the message was sent: the reply is what changed since. Empty once a
   * newer message was sent.
   */
  before: TuiScreen
}>

/** How long the screen stays still before the CLI counts as done. */
export const TUI_QUIET_MS = 1_500
/** A CLI that keeps redrawing (a clock, an animation) is done once its reply holds this long. */
export const TUI_REPLY_SETTLED_MS = 4_000
/** How long a message waits for the CLI to draw anything before chat stops saying it works. */
export const TUI_FIRST_OUTPUT_MS = 15_000
/** A CLI that just started is ready for its first message once its screen holds this long. */
export const TUI_READY_QUIET_MS = 1_500
/** A CLI whose start chat did not see draw is taken as ready after this long. */
export const TUI_READY_SILENT_MS = 3_000
/** The longest a first message waits for its CLI to start drawing. */
export const TUI_READY_MAX_MS = 20_000
/** The longest a first message waits for its CLI to be started in the terminal's shell. */
export const TUI_START_MAX_MS = 90_000
/** Between the message and its Enter, so a CLI does not read the Enter as part of a paste. */
const SUBMIT_DELAY_MS = 40
/**
 * How long a typed message gets to show on screen before it is typed again, once: a CLI that is
 * still starting can drop what was typed (seen with Codex and OpenCode on a first message).
 */
export const TUI_ECHO_WAIT_MS = 1_500
const ECHO_POLL_MS = 50
const READ_COALESCE_MS = 80
const TICK_MS = 250

/** What an answered turn keeps of its screen: only the newest turn's reply is still read off one. */
const NO_SCREEN: TuiScreen = { lines: [], top: 0, alternate: false }

const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

/** Whether `check` holds within `ms`, polling. */
async function waitFor(check: () => boolean, ms: number): Promise<boolean> {
  const until = Date.now() + ms
  while (!check()) {
    if (Date.now() >= until) return false
    await delay(ECHO_POLL_MS)
  }
  return true
}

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

/** Drops every session's turns, waiting first messages and unsent first texts (tests). */
export function resetTuiTurns(): void {
  store.setTurns(new Map())
  resetFirstMessages()
}

/**
 * Calls `onReady` once the CLI in `bridge` has started, drawn and gone still, or `onNeverStarted`
 * when its shell never ran it. Returns the cancel.
 */
function whenCliReady(options: {
  bridge: () => TuiBridge | undefined
  now: () => number
  /** When the CLI last drew anything. */
  lastOutput: () => number | undefined
  onReady: () => void
  onNeverStarted: (bridge: TuiBridge) => void
}): () => void {
  const waitingSince = options.now()
  // When the CLI was first seen running; output before then is the shell's.
  let startedAt: number | undefined
  const timer = setInterval(() => {
    const at = options.now()
    const bridge = options.bridge()
    // The terminal's shell has not started the CLI: typed now, the message would be the shell's.
    if (bridge?.programRunning?.() === false) {
      startedAt = undefined
      if (at - waitingSince < TUI_START_MAX_MS) return
      clearInterval(timer)
      options.onNeverStarted(bridge)
      return
    }
    startedAt ??= at
    // Drawn and still; a CLI seen drawing nothing yet gets a moment to start.
    const lastOutput = options.lastOutput()
    const ready =
      lastOutput !== undefined && lastOutput >= startedAt
        ? at - lastOutput >= TUI_READY_QUIET_MS
        : at - startedAt >= TUI_READY_SILENT_MS
    if (!ready && at - startedAt < TUI_READY_MAX_MS) return
    clearInterval(timer)
    options.onReady()
  }, TICK_MS)
  return () => clearInterval(timer)
}

/** How often text waits out a question of the CLI's own (a folder trust menu) before it stays. */
const HAND_OVER_TRIES = 3

/**
 * A new session's first message, for an agent whose terminal takes the pane from Chat UI. One that
 * was sent is typed in and entered; one still being written is only put in the agent's own input,
 * for the person to go on with. It waits for the CLI to be ready, and text the CLI does not show
 * (it asks something of its own first) waits for its next screen. Returns the cancel; what was not
 * handed over stays kept.
 */
export function handTextToTerminal(options: {
  runtimeSessionId: string
  bridge: TuiBridge
  onTyped?: () => void
  now?: () => number
}): () => void {
  const { runtimeSessionId, bridge } = options
  const now = options.now ?? Date.now
  if (!firstMessageWaits(runtimeSessionId)) return () => undefined
  let cancelled = false
  let cancelWait: (() => void) | undefined
  let lastOutput: number | undefined
  let onOutput: (() => void) | undefined
  const unsubscribe = bridge.onChange(() => {
    lastOutput = now()
    onOutput?.()
  })
  const stop = () => {
    cancelled = true
    cancelWait?.()
    unsubscribe()
  }
  const hand = async (): Promise<boolean> => {
    const sent = takeTuiPrompt(runtimeSessionId)
    const text = sent ?? launchText(runtimeSessionId)
    if (text === '') return true
    const before = bridge.screen()
    const block = bridge.bracketedPaste()
    // Unsent text goes in only as one paste: typed key by key it could answer a menu.
    const typed =
      (sent !== undefined || block) && bridge.write(tuiInputBytes(text, block).body)
        ? await waitFor(() => tuiShowsTyped(before, bridge.screen(), text), TUI_ECHO_WAIT_MS)
        : false
    if (sent === undefined) {
      if (typed && launchText(runtimeSessionId) === text) keepLaunchText(runtimeSessionId, '')
      return typed
    }
    if (!typed) {
      queueTuiPrompt(runtimeSessionId, sent)
      return false
    }
    await delay(SUBMIT_DELAY_MS)
    bridge.write(tuiInputBytes(text, false).submit)
    return true
  }
  const attempt = (left: number) => {
    onOutput = undefined
    cancelWait = whenCliReady({
      bridge: () => bridge,
      now,
      lastOutput: () => lastOutput,
      onNeverStarted: stop,
      onReady: () => {
        void hand().then((done) => {
          if (done) options.onTyped?.()
          if (done || left <= 1) stop()
          else if (!cancelled) onOutput = () => attempt(left - 1)
        })
      },
    })
  }
  attempt(HAND_OVER_TRIES)
  return stop
}

export type TuiConversation = Readonly<{
  turns: Accessor<readonly TuiTurn[]>
  working: Accessor<boolean>
  send: (text: string) => Promise<void>
  /** Interrupts the CLI (Esc, as its own hint says). */
  stop: () => void
  /** Presses a key in the CLI (its menus and prompts). */
  press: (key: TuiKey) => void
  /** Sends an unsent message again (once the CLI's own question is answered). */
  resend: (turnId: string) => Promise<void>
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
    // A finished reply stays as it ended: later screens hold the next message being typed.
    if (!bridge || !latest || (latest.state !== 'working' && !finish)) return
    const screen = bridge.screen()
    // An unsent message's turn shows the CLI's own question as its screen shows it.
    const reply = latest.unsent
      ? tuiScreenText(screen)
      : tuiReply(latest.before, screen, latest.text)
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

  /** Shows `text` as a message not sent, over the terminal's screen as it is. */
  const keepUnsent = (key: string, bridge: TuiBridge, text: string) => {
    const asked = bridge.screen()
    updateTurns(key, (current) => [
      ...current.map((turn) =>
        turn.state === 'working' ? { ...turn, state: 'done' as const } : turn
      ),
      {
        id: `tui-${randomId()}`,
        text,
        reply: tuiScreenText(asked),
        state: 'done',
        unsent: true,
        sentAt: new Date(now()).toISOString(),
        before: asked,
      },
    ])
  }

  const send = async (text: string) => {
    const bridge = untrack(options.bridge)
    if (!bridge) throw new Error('The terminal this session runs in is not open.')
    const key = untrack(options.sessionKey)
    const before = bridge.screen()
    const typeIn = async () => {
      // Asked each time: a CLI that was still starting may turn bracketed paste on meanwhile.
      const bytes = tuiInputBytes(text, bridge.bracketedPaste())
      if (!bridge.write(bytes.body)) throw new Error('The terminal did not take the message.')
      return waitFor(() => tuiShowsTyped(before, bridge.screen(), text), TUI_ECHO_WAIT_MS)
    }
    const shown = (await typeIn()) || (await typeIn())
    // Enter now would answer whatever the CLI is asking (Codex's folder trust menu picks
    // "Trust and continue"). Show what it asks instead, for the person to answer.
    if (!shown) return keepUnsent(key, bridge, text)
    await delay(SUBMIT_DELAY_MS)
    // Before the Enter: a CLI can answer before the write returns.
    restartWatch()
    bridge.write(tuiInputBytes(text, false).submit)
    updateTurns(key, (current) => [
      // A newer message ends the reply before it where it stands, and lets its screen go: that is
      // the terminal's whole scrollback, once per message.
      ...current.map((turn) =>
        turn.before === NO_SCREEN ? turn : { ...turn, state: 'done' as const, before: NO_SCREEN }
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
      if (!runtimeSessionId || !tuiPromptWaits(runtimeSessionId)) return
      return whenCliReady({
        bridge: () => untrack(options.bridge),
        now,
        lastOutput: () => lastOutput,
        onReady: () => {
          const text = takeTuiPrompt(runtimeSessionId)
          if (text) void send(text).catch(() => queueTuiPrompt(runtimeSessionId, text))
        },
        onNeverStarted: (bridge) => {
          const text = takeTuiPrompt(runtimeSessionId)
          if (text) keepUnsent(untrack(options.sessionKey), bridge, text)
        },
      })
    }
  )

  /** Sends an unsent message again, in place of its turn. */
  const resend = async (turnId: string) => {
    const key = untrack(options.sessionKey)
    const turn = untrack(turns).find((candidate) => candidate.id === turnId)
    // Not while the shell has the terminal: the message stays unsent.
    if (!turn?.unsent || untrack(options.bridge)?.programRunning?.() === false) return
    updateTurns(key, (current) => current.filter((candidate) => candidate.id !== turnId))
    try {
      await send(turn.text)
    } catch {
      // The terminal is closed or refused it: the message goes back, still unsent, not lost.
      updateTurns(key, (current) => [...current, turn])
    }
  }

  return { turns, working, send, resend, stop: () => press('escape'), press }
}
