// Browser-side harness for the REAL dev-view terminal pane (#538 Playwright
// lane). This module is served through the app's own Vite dev server (loaded
// via /@fs/ so @solidjs/vite-plugin compiles it exactly like application code)
// and mounts packages/dev-view/src/terminal/terminal-pane.tsx against a
// scripted terminal-bytes-v1 socket the spec drives through
// window.__adeaTerminalPaneHarness. It is never imported by the Playwright
// runner itself; the spec-side half is dev-terminal-pane-harness.ts.
//
// The scripted socket mirrors the fixture journey's contract (opened → data …,
// input frames back) so the pane sees the same surface the Dev Runtime stream
// provides, including a close/reopen cycle that stands in for a sidecar
// restart: the pane's transport reconnects with a fresh grant and a bumped
// generation, exactly as it would against a restarted sidecar.
import { render } from '@solidjs/web'
// Production provides canonical terminal roles through this theme stylesheet.
import './harness.css'
import {
  applyAppearanceFontSettings,
  DEFAULT_APPEARANCE_EDITOR_FONT_SETTINGS,
  type AppearanceEditorFontFamilyId,
} from '@adea-ai/ui/lib/appearance-font-settings'

import { TerminalPane, type TerminalPaneProps } from '@adea-ai/dev-view/terminal'
import type { DevStreamFrame, ShellProfile } from '@adea-ai/types/dev-runtime'

type ConnectHandlers = Parameters<TerminalPaneProps['connect']>[0]
type AttachContext = Parameters<TerminalPaneProps['connect']>[1]
type StreamSocket = ReturnType<TerminalPaneProps['connect']>
type ObservationHandler = Parameters<NonNullable<TerminalPaneProps['subscribeToObservations']>>[0]
type ShellObservation = Parameters<ObservationHandler>[0]

const encoder = new TextEncoder()
const decoder = new TextDecoder()

const state = {
  /** Next output sequence the scripted sidecar will emit. */
  nextSeq: 0,
  generation: 1,
  socketSerial: 0,
  activeSocketSerial: 0,
  handlers: null as ConnectHandlers | null,
  inputsByGeneration: new Map<number, string[]>(),
  resizes: [] as Array<{ cols: number; rows: number; generation: number }>,
  copies: [] as string[],
  newTerminals: [] as string[],
  restarts: 0,
  dataFramesEmitted: 0,
  /** What this generation wrote, which an attach from the start repaints. */
  screen: '',
  echo: true,
  bufferedAmount: 0,
  failNextInputSend: false,
}

function recordInput(generation: number, bytes: Uint8Array): void {
  const list = state.inputsByGeneration.get(generation) ?? []
  list.push(decoder.decode(bytes))
  state.inputsByGeneration.set(generation, list)
}

/**
 * One scripted sidecar connection; a restart retires the previous one. The pane may attach again
 * from the start of the same generation, as when its width changed before the first repaint: like
 * the host, this then numbers its output from there and repaints the screen.
 */
function scriptedConnect(handlers: ConnectHandlers, context: AttachContext): StreamSocket {
  state.handlers = handlers
  const serial = ++state.socketSerial
  state.activeSocketSerial = serial
  const generation = state.generation
  if (context.fromSequence === '0' && context.generation === generation) state.nextSeq = 0
  let open = true
  const socket = {
    get open() {
      return open && state.activeSocketSerial === serial
    },
    get bufferedAmount() {
      return state.bufferedAmount
    },
    send: (frame: DevStreamFrame) => {
      if (frame.type === 'resize') {
        state.resizes.push({ cols: frame.cols, rows: frame.rows, generation: frame.generation })
        return
      }
      if (frame.type !== 'input') return
      recordInput(generation, frame.bytes)
      if (state.failNextInputSend) {
        state.failNextInputSend = false
        throw new Error('scripted ambiguous input send')
      }
      // A real PTY echoes what it receives; the scripted sidecar mirrors that
      // so compose and raw typing share the observable transport round trip.
      if (state.echo) writeOutput(decoder.decode(frame.bytes))
    },
    close: () => {
      open = false
    },
  }
  queueMicrotask(() => {
    handlers.onFrame({
      type: 'opened',
      protocol: 'terminal-bytes-v1',
      generation,
      nextSequence: String(state.nextSeq),
    })
    // Replay the durable anchor line so attach-time rendering is observable. A spec that drives
    // the command input asks for the shell wrapper's verified report (OSC 6974 `S`) first, as the
    // host re-emits it on attach: the ADEA view's command input belongs only to a shell the
    // wrapper reports, and without one the grid keeps the keys.
    const shellReport = window.adeaTerminalPaneShellReport ? '\u001b]6974;S;sh;adea\u0007' : ''
    handlers.onFrame({
      type: 'data',
      sequence: String(state.nextSeq++),
      bytes: encoder.encode(
        shellReport + 'scripted sidecar attached (generation ' + generation + ')\r\n' + state.screen
      ),
    })
  })
  return socket as unknown as StreamSocket
}

/** Emits one data frame with the next sequence, like the live PTY stream. */
function writeOutput(text: string): void {
  if (!state.handlers) return
  state.dataFramesEmitted += 1
  state.screen += text
  state.handlers.onFrame({
    type: 'data',
    sequence: String(state.nextSeq++),
    bytes: encoder.encode(text),
  })
}

/** Closes the live socket; the pane's transport reconnects (new grant). */
function restartSidecar(): void {
  state.restarts += 1
  state.generation += 1
  state.screen = ''
  state.bufferedAmount = 0
  const handlers = state.handlers
  state.handlers = null
  state.activeSocketSerial = 0
  handlers?.onClose()
}

function subscribeToObservations(handler: ObservationHandler): () => void {
  const at = new Date().toISOString()
  const observations: ShellObservation[] = [
    { kind: 'preexec', command: 'printf fixture', at, sequence: '0' },
    { kind: 'cwd', cwd: '/fixture/runtime', at },
    { kind: 'precmd', exitCode: 0, at, sequence: '0' },
  ]
  queueMicrotask(() => {
    for (const observation of observations) handler(observation)
  })
  return () => undefined
}

let disposePane: (() => void) | undefined

const harness = {
  /** Unmounts the pane, as closing the terminal tab does. */
  unmount() {
    disposePane?.()
    disposePane = undefined
  },
  /** Sets the Terminal font axis, which the pane follows (never the Code axis). */
  setTerminalFont(family: AppearanceEditorFontFamilyId, size: number) {
    applyAppearanceFontSettings(document.documentElement, {
      ...DEFAULT_APPEARANCE_EDITOR_FONT_SETTINGS,
      terminal: { family, size },
    })
  },
  write: writeOutput,
  restart: restartSidecar,
  setEcho(on: boolean) {
    state.echo = on
  },
  setBufferedAmount(bytes: number) {
    state.bufferedAmount = bytes
  },
  failNextInputSend() {
    state.failNextInputSend = true
  },
  report() {
    return {
      generation: state.generation,
      sockets: state.socketSerial,
      restarts: state.restarts,
      dataFramesEmitted: state.dataFramesEmitted,
      inputsByGeneration: Object.fromEntries(state.inputsByGeneration),
      resizes: state.resizes,
      copies: state.copies,
      newTerminals: state.newTerminals,
    }
  },
}

export type TerminalPaneHarness = typeof harness

declare global {
  interface Window {
    __adeaTerminalPaneHarness: TerminalPaneHarness
    /** Set before the harness mounts: the scripted sidecar reports a wrapped shell on attach. */
    adeaTerminalPaneShellReport?: boolean
  }
}

// Host profile ids are UUIDs; the device default only stores ids of that shape.
const SH_PROFILE_ID = '00000000-0000-4000-8000-00000000d0a1'
const BASH_PROFILE_ID = '00000000-0000-4000-8000-00000000d0a2'

function mount() {
  const container = document.getElementById('harness-root')
  if (!container) throw new Error('harness root missing')
  // Mirror the app's prepaint theme: production paints the canonical
  // `--terminal-*` roles from the `[data-theme]` rule in theme-variants.css.
  // Without the attribute every role is empty, xterm gets no cursor or
  // selection colour, and search never receives the decoration options it
  // needs to report match counts (the count sat on its searching spinner).
  document.documentElement.dataset.theme = 'adea-dark'
  // Mirror the app's prepaint System defaults before xterm measures glyphs.
  applyAppearanceFontSettings(document.documentElement, DEFAULT_APPEARANCE_EDITOR_FONT_SETTINGS)
  const shellProfiles: readonly ShellProfile[] = [
    { id: SH_PROFILE_ID, label: 'sh', argv: ['/bin/sh'] },
    { id: BASH_PROFILE_ID, label: 'bash', argv: ['/bin/bash'] },
  ]
  disposePane = render(
    () => (
      <TerminalPane
        connect={scriptedConnect}
        fromSequence="0"
        subscribeToObservations={subscribeToObservations}
        copyText={async (text) => {
          state.copies.push(text)
          return 'granted'
        }}
        worktreeId="fixture-worktree"
        worktreeLabel="Example project"
        shellProfiles={shellProfiles}
        preferredShell="/bin/sh"
        currentShellProfileId={SH_PROFILE_ID}
        onNewTerminal={() => state.newTerminals.push('default')}
      />
    ),
    container
  )
  window.__adeaTerminalPaneHarness = harness
}

mount()
