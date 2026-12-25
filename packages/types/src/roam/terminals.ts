/** A Roam session's terminals. Their programs run on the machine, so they outlive the app. */

export type RoamTerminalAccess = 'use' | 'watch'
export type RoamTerminalPlace = Readonly<{ machine: string; folder: string }>

export type RoamTerminal = Readonly<{
  terminal: string
  /** The session's first terminal is 1. */
  number: number
  /** The name a person gave it, or ''. */
  name: string
  location: RoamTerminalPlace
  openedAt: number
  run:
    | Readonly<{ kind: 'running' }>
    | Readonly<{ kind: 'ended'; at: number; exitCode: number | null }>
  openedBy: string
  mine: boolean
  access: RoamTerminalAccess
  /** The title its program set, or ''. */
  title: string
  /** False while its machine does not answer. */
  reachable: boolean
  outputAt: number | null
}>

export type RoamTerminalMachine = Readonly<{
  machine: string
  name: string
  access: string
  status: unknown
}>

/** Every terminal kept on one machine, also one whose session is gone. */
export type RoamKeptTerminal = Readonly<{
  kept: string
  owner: Readonly<{ kind: 'session'; session: string; live: boolean }> | Readonly<{ kind: 'lost' }>
  number?: number
  name: string
  folder?: string
  startedAt: number
  /** Null while its program runs. */
  exitCode: number | null
}>

export type RoamTerminalEvent =
  | Readonly<{ type: 'attached'; attachment: string; access: RoamTerminalAccess }>
  /** The whole screen, base64 terminal bytes drawn at this size. It starts a new link. */
  | Readonly<{ type: 'snapshot'; link: number; cols: number; rows: number; data: string }>
  | Readonly<{ type: 'output'; link: number; data: string }>
  | Readonly<{ type: 'size'; cols: number; rows: number }>
  /** The number this view's resizes name while it sets the size; null while another view does. */
  | Readonly<{ type: 'driving'; drive: number | null }>
  | Readonly<{ type: 'reconnecting' }>
  | Readonly<{ type: 'ended'; exitCode: number | null }>
  | Readonly<{ type: 'gone' }>

type Named = Readonly<{ session: string; terminal: string }>
type Size = Readonly<{ cols: number; rows: number }>

export interface RoamTerminalOps {
  'terminals.watch': {
    mode: 'watch'
    input: { session: string }
    event: {
      terminals: readonly RoamTerminal[]
      machines: readonly RoamTerminalMachine[]
      /** Where a new terminal opens; null when the session works in no folder. */
      place: RoamTerminalPlace | null
    }
  }
  'terminals.open': {
    mode: 'call'
    input: {
      session: string
      at?: { machine: string; folder?: string }
      name?: string
      size: Size
      scheme?: 'light' | 'dark'
    }
    output: { terminal: string }
  }
  'terminals.attach': {
    mode: 'watch'
    input: Named & { readOnly?: boolean }
    event: RoamTerminalEvent
  }
  /** `data` is base64, at most 88,000 characters. */
  'terminals.input': { mode: 'call'; input: { attachment: string; data: string }; output: unknown }
  /** `total` counts every byte of the link drawn so far, its snapshot included. */
  'terminals.ack': {
    mode: 'call'
    input: { attachment: string; link: number; total: number }
    output: unknown
  }
  'terminals.resize': { mode: 'call'; input: Named & Size & { drive?: number }; output: unknown }
  'terminals.theme': {
    mode: 'call'
    input: Named & { foreground: number; background: number }
    output: unknown
  }
  'terminals.rename': { mode: 'call'; input: Named & { name: string }; output: unknown }
  'terminals.close': {
    mode: 'call'
    input: Named & { force?: boolean }
    output: { kind: 'closed' } | { kind: 'busy'; program: string }
  }
  'terminals.watchMachine': {
    mode: 'watch'
    input: { workspace: string; machine: string }
    event: { terminals: readonly RoamKeptTerminal[] }
  }
  'terminals.killOnMachine': {
    mode: 'call'
    input: { workspace: string; machine: string; kept: string }
    output: unknown
  }
}
