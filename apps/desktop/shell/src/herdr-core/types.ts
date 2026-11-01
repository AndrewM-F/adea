// The slice of the Herdr Core preview API (protocol generation 1) that Adea
// uses. Core's own `hc schema` is the source of truth; `hello` lists the
// methods a running core serves and the client refuses a core missing any
// method named in REQUIRED_METHODS, so drift fails loudly at connect time.

export const CORE_PROTOCOL_GENERATION = 1

export type CoreInfo = Readonly<{ id: string; name: string }>

export type HelloResult = Readonly<{
  core: CoreInfo
  features: readonly string[]
  framed: boolean
  generation: number
  methods: readonly string[]
  version: string
}>

export type TerminalState = 'live' | 'finished'

export type ProgramStatus = Readonly<{ state: string } & Record<string, unknown>>

export type Foreground = Readonly<{
  pid: number
  name: string
  argv: readonly string[]
  cwd: string
}>

/** One terminal record as Core reports it (`Terminal` in the OpenRPC document). */
export type CoreTerminal = Readonly<{
  /** `t7` for a local terminal, `machine/t7` for one on an added machine. */
  address: string
  argv: readonly string[]
  cols: number
  rows: number
  cwd: string
  created_ms: number
  exit_code?: number | null
  finished_ms?: number | null
  foreground?: Foreground | null
  keep: boolean
  labels: Readonly<Record<string, string>>
  name?: string | null
  parent?: string | null
  pid?: number | null
  reason?: string | null
  reported: boolean
  signal?: number | null
  state: TerminalState
  status?: ProgramStatus | null
  title: string
  turn: number
}>

export type CoreMachine = Readonly<{
  name: string
  target?: string | null
  via?: string | null
  temporary?: boolean
  state?: string
  version?: string | null
  error?: string | null
}> &
  Readonly<Record<string, unknown>>

export type ExecResult = Readonly<{
  exit_code: number | null
  stdout: string
  stderr: string
}> &
  Readonly<Record<string, unknown>>

export type FileReadResult = Readonly<{ content: string }> & Readonly<Record<string, unknown>>

export type ReadResult = Readonly<{ text: string }> & Readonly<Record<string, unknown>>

/** `events.subscribe`'s reply: the matching terminals and where the stream begins. */
export type SubscribeResult = Readonly<{
  seq: number
  terminals: readonly CoreTerminal[]
  channel?: number
}>

export type CoreEvent =
  | Readonly<{ type: 'created' | 'restarted'; terminal: string; seq: number; data: CoreTerminal }>
  | Readonly<{
      type: 'lost' | 'finished'
      terminal: string
      seq: number
      data: Readonly<{
        reason: string | null
        exit_code: number | null
        signal: number | null
        finished_ms: number | null
      }>
    }>
  | Readonly<{ type: 'removed'; terminal: string; seq: number; data: Readonly<{}> }>
  | Readonly<{ type: 'keep'; terminal: string; seq: number; data: Readonly<{ keep: boolean }> }>
  | Readonly<{
      type: 'status'
      terminal: string
      seq: number
      data: Readonly<{
        status: ProgramStatus | null
        records: Readonly<Record<string, ProgramStatus>>
        reported: boolean
      }>
    }>
  | Readonly<{
      type: 'turn'
      terminal: string
      seq: number
      data: Readonly<{ turn: number; state: string }>
    }>
  | Readonly<{ type: 'title'; terminal: string; seq: number; data: Readonly<{ title: string }> }>
  | Readonly<{
      type: 'labels'
      terminal: string
      seq: number
      data: Readonly<{ labels: Readonly<Record<string, string>>; record?: CoreTerminal }>
    }>
  | Readonly<{
      type: 'size'
      terminal: string
      seq: number
      data: Readonly<{ cols: number; rows: number }>
    }>
  | Readonly<{
      type: 'foreground'
      terminal: string
      seq: number
      data: Foreground | null
    }>

/** Methods the client calls; a core that does not list all of them is refused. */
export const REQUIRED_METHODS = [
  'hello',
  'server.status',
  'terminal.run',
  'terminal.list',
  'terminal.get',
  'terminal.kill',
  'terminal.rm',
  'terminal.keep',
  'terminal.label',
  'terminal.read',
  'terminal.attach',
  'terminal.send',
  'terminal.keys',
  'terminal.interrupt',
  'machine.exec',
  'file.read',
  'events.subscribe',
  'machine.add',
  'machine.list',
  'machine.connect',
  'machine.rm',
] as const
