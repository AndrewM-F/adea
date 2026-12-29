// Adea's terminal domain over Herdr Core. Core owns the PTYs, processes,
// screens and history; this module owns what Core does not know: which Adea
// scope, runtime session and worktree a terminal belongs to, and the
// (terminalId, generation) identity the rest of the Dev Runtime binds to.
//
// The binding lives in the terminal's Core labels and its 32-hex Core name, so
// it survives an app restart: a terminal that kept running while Adea was
// closed is found again by its labels, and is visible only to the scope that
// created it. Nothing here is a second source of truth for process state.
import { forHost } from '../../flatpak-host'
import type { CarriedSessions } from '../carried-sessions'
import type { Scope } from '../../../../../../packages/types/src/dev-runtime'
import {
  CoreError,
  type CoreAttachStream,
  type CoreHost,
  type CoreStreamClose,
  type CoreTerminal,
} from '../../herdr-core'
import {
  observeNativeTerminalProcesses,
  type TerminalProcessObservation,
} from '../resources/terminal-processes'
import { foregroundProgramLabel } from './foreground-program-label'
import { terminalLocaleEnv } from './locale-env'
import { onTerminalDisplay, terminalAppearanceEnv, terminalDisplay } from './terminal-appearance'

const LABEL = {
  account: 'adea.account',
  workspace: 'adea.workspace',
  node: 'adea.node',
  session: 'adea.session',
  worktree: 'adea.worktree',
  generation: 'adea.generation',
  process: 'adea.process',
  pid: 'adea.pid',
  profile: 'adea.profile',
} as const

const NAME_PATTERN = /^[0-9a-f]{32}$/

/** The Core name of an Adea terminal id (a UUID without its hyphens: Core names are at most 32 characters). */
function coreNameFor(terminalId: string): string {
  return terminalId.replaceAll('-', '')
}

function terminalIdFor(name: string): string {
  return `${name.slice(0, 8)}-${name.slice(8, 12)}-${name.slice(12, 16)}-${name.slice(16, 20)}-${name.slice(20)}`
}

type TerminalBinding = Readonly<{
  runtimeSessionId: string
  worktreeId: string
  processRecordId: string
  shellProfileId?: string
}>

/** An Adea terminal: its binding, current generation and Core's record of the process. */
export type AdeaTerminal = TerminalBinding &
  Readonly<{ terminalId: string; scope: Scope; generation: number; core: CoreTerminal }>

const AGENT_STATES = ['idle', 'working', 'done', 'blocked', 'error'] as const
const BLOCK_KINDS = ['permission', 'question', 'auth'] as const

/**
 * What a program reported about itself over OSC 7501 (Core parses and holds
 * it). It is the program's own claim, never Adea's inference: nothing here is
 * derived from output text, timing or process state.
 */
type AgentStatus = Readonly<{
  state: (typeof AGENT_STATES)[number]
  kind?: (typeof BLOCK_KINDS)[number]
  message?: string
  title?: string
  app?: string
}>

export type TerminalStatusNotice = Readonly<{
  terminalId: string
  generation: number
  status: AgentStatus
}>

/** The process in a terminal's foreground: its name, or undefined while its shell is in front. */
export type TerminalForegroundNotice = Readonly<{
  terminalId: string
  generation: number
  program: string | undefined
}>

function agentStatusFrom(raw: Readonly<Record<string, unknown>>): AgentStatus | undefined {
  const state = AGENT_STATES.find((candidate) => candidate === raw.state)
  if (!state) return undefined
  const kind = BLOCK_KINDS.find((candidate) => candidate === raw.kind)
  const text = (value: unknown): string | undefined =>
    typeof value === 'string' && value.length > 0 ? value.slice(0, 500) : undefined
  const message = text(raw.msg)
  const title = text(raw.title)
  const app = text(raw.app)
  return {
    state,
    ...(kind ? { kind } : {}),
    ...(message ? { message } : {}),
    ...(title ? { title } : {}),
    ...(app ? { app } : {}),
  }
}

type TerminalExit = Readonly<{
  terminalId: string
  generation: number
  /** The observed exit code; null when the process ended by signal. */
  exitCode: number | null
}>

type ViewerHandlers = Readonly<{
  onData: (bytes: Uint8Array) => void
  onClose: (close: CoreStreamClose) => void
  /** The owner returns credit with `credit`; Core then paces the viewer (see herdr-core/connection.ts). */
  manualCredit?: boolean
}>

export type TerminalViewer = Readonly<{
  write: (bytes: Uint8Array) => void
  resize: (cols: number, rows: number) => void
  /** Tells Core this many output bytes were taken, so it may send that many more. */
  credit: (bytes: number) => void
  detach: () => void
}>

export type TerminalBackend = {
  /** `healthy` while Core is connected, `degraded` while it reconnects, `faulted` when it cannot run. */
  health(): 'healthy' | 'degraded' | 'faulted'
  create(spec: {
    terminalId: string
    binding: TerminalBinding
    cwd: string
    /** Empty runs the machine's own shell. */
    argv: readonly string[]
    cols: number
    rows: number
    /** Replace a lost program with a fresh shell, e.g. after a reboot; never re-runs the command. */
    keep: boolean
    /** An added SSH machine to run on (its `cwd` is a path there). Absent: this machine. */
    machine?: string
    /** Extra environment for the program (the shell wrapper's launch variables). */
    env?: Readonly<Record<string, string>>
  }): Promise<AdeaTerminal>
  list(): readonly AdeaTerminal[]
  observeSessionProcesses(
    runtimeSessionId: string,
    worktreeId?: string
  ): Promise<readonly TerminalProcessObservation[]>
  get(terminalId: string): AdeaTerminal | undefined
  /**
   * Attaches a viewer at the terminal's last requested size; Core paints the current screen first
   * (below `history` lines of scrollback, reflowed to that size), then streams live output.
   */
  attach(
    terminalId: string,
    handlers: ViewerHandlers,
    options?: Readonly<{ history?: number }>
  ): Promise<TerminalViewer>
  /** Sends keystrokes through the newest viewer, opening a silent one when none is attached. */
  write(terminalId: string, bytes: Uint8Array): Promise<void>
  resize(terminalId: string, cols: number, rows: number): void
  interrupt(terminalId: string): Promise<void>
  kill(terminalId: string): Promise<void>
  /**
   * Ends the terminal for good: restart switched off, the program ended with Core's kill (hangup,
   * then terminate, then kill), then the terminal removed from Core. A kept shell is never given a
   * fresh one and nothing of it is left to adopt.
   */
  end(terminalId: string, expectedGeneration?: number): Promise<void>
  /** The screen and up to `lines` lines of history, as text. */
  read(terminalId: string, lines: number): Promise<string>
  onExit(callback: (exit: TerminalExit) => void): () => void
  /** The state the program last reported over OSC 7501, if it ever did. */
  status(terminalId: string): AgentStatus | undefined
  /** A program in a terminal reported its state over OSC 7501 (only reported states, never inferred ones). */
  onStatus(callback: (notice: TerminalStatusNotice) => void): () => void
  /** A terminal got a new process (a kept shell replaced a lost program): old-generation work must stop. */
  onGenerationChange(callback: (terminalId: string, generation: number) => void): () => void
  /**
   * The process in a terminal's foreground changed: `program` names it (its executable's name only,
   * never its arguments), undefined once the terminal's own program (its shell) is in front again.
   */
  onForeground(callback: (notice: TerminalForegroundNotice) => void): () => void
  /**
   * How many Adea terminals Core keeps running for another scope: a workspace or account this
   * device is not showing now. They are left running (switching workspaces never ends a session's
   * shells) and come back when that workspace is opened again; this only counts them.
   */
  otherScopeLiveCount(): number
  /**
   * Ends every Adea terminal Core holds for another scope and removes it from Core: signing out
   * or switching accounts does not leave another account's or workspace's shells running, where
   * the device-local surface can never reach them. Answers how many terminals were ended. One
   * that cannot be ended never stops the rest.
   */
  endOtherScopeTerminals(): Promise<number>
  /** The program PIDs of every live Adea terminal Core holds, whatever its scope. */
  livePids(): readonly number[]
  /** The Adea terminal ids Core holds for any scope, live or finished. */
  heldTerminalIds(): ReadonlySet<string>
  dispose(): void
}

export function mapCoreError(error: unknown): { code: string; message: string } {
  if (error instanceof CoreError) {
    const code =
      {
        not_found: 'not_found',
        machine_unknown: 'not_found',
        unavailable: 'unavailable',
        timeout: 'timeout',
        spawn_failed: 'spawn_failed',
        stale_generation: 'stale_generation',
        incompatible: 'unavailable',
        binary_missing: 'unavailable',
        invalid_params: 'invalid_state',
        name_taken: 'invalid_state',
        finished: 'invalid_state',
        process_inventory_unsupported: 'capability_unavailable',
      }[error.kind] ?? 'invalid_state'
    return { code, message: error.message }
  }
  return { code: 'unavailable', message: error instanceof Error ? error.message : String(error) }
}

const ADDRESS_ORDER = new Intl.Collator('en', { numeric: true })

/** Oldest first; terminals made in the same millisecond by Core's address (`t7` before `t10`). */
function byCreation(left: AdeaTerminal, right: AdeaTerminal): number {
  return (
    left.core.created_ms - right.core.created_ms ||
    ADDRESS_ORDER.compare(left.core.address, right.core.address)
  )
}

/** A new terminal's variables: a machine's go as they are, this computer's as it names its paths. */
function forCore(machine: string | undefined, env: Record<string, string>): Record<string, string> {
  if (machine) return env
  return Object.fromEntries(Object.entries(env).map(([name, value]) => [name, forHost(value)]))
}

export function createTerminalBackend(input: {
  core: CoreHost
  scope: Scope
  /** Sessions carried from one scope to another at sign-in, their terminals still running. */
  carried?: readonly CarriedSessions[]
}): TerminalBackend {
  const { core, scope, carried = [] } = input
  const generations = new Map<string, number>()
  const exitObservers = new Set<(exit: TerminalExit) => void>()
  const statusObservers = new Set<(notice: TerminalStatusNotice) => void>()
  const foregroundObservers = new Set<(notice: TerminalForegroundNotice) => void>()
  const generationObservers = new Set<(terminalId: string, generation: number) => void>()
  const viewers = new Map<string, Set<{ stream: CoreAttachStream; cols: number; rows: number }>>()
  const silent = new Map<string, Promise<CoreAttachStream>>()
  /** What tells Core the colours for a new terminal until its first pane attaches. */
  const starting = new Map<string, Promise<CoreAttachStream>>()
  /** Viewer attaches still waiting for Core's reply, per terminal. */
  const attaching = new Map<string, Set<Promise<unknown>>>()
  /** The last write queued per terminal: keystrokes reach Core one after another, in order. */
  const writes = new Map<string, Promise<void>>()
  // Core has no size at creation; the size the client asked for is applied at attach.
  const sizes = new Map<string, Readonly<{ cols: number; rows: number }>>()
  const pids = new Map<string, number | null | undefined>()
  /** The terminals of this scope the mirror listed at its last change. */
  const listed = new Set<string>()

  const labelledFor = (labels: Readonly<Record<string, string>>, of: Scope): boolean =>
    labels[LABEL.account] === of.accountId &&
    labels[LABEL.workspace] === of.workspaceId &&
    labels[LABEL.node] === of.runtimeNodeId

  /** The carry that took this terminal's session out of the scope its labels still name. */
  function carriedFrom(labels: Readonly<Record<string, string>>): CarriedSessions | undefined {
    const sessionId = labels[LABEL.session]
    if (!sessionId) return undefined
    return carried.find(
      (move) => labelledFor(labels, move.from) && move.sessions.includes(sessionId)
    )
  }

  /** The labels a carried terminal gets: its new scope, and its checkout's id there. */
  function labelsAfter(move: CarriedSessions, labels: Readonly<Record<string, string>>) {
    const worktreeId = labels[LABEL.worktree]
    return {
      [LABEL.account]: move.to.accountId,
      [LABEL.workspace]: move.to.workspaceId,
      [LABEL.node]: move.to.runtimeNodeId,
      ...(worktreeId ? { [LABEL.worktree]: move.ids[worktreeId] ?? worktreeId } : {}),
    }
  }

  /** A terminal's labels as this scope reads them; undefined for another scope's terminal. */
  function ownLabels(
    labels: Readonly<Record<string, string>>
  ): Readonly<Record<string, string>> | undefined {
    const move = carriedFrom(labels)
    const now = move ? { ...labels, ...labelsAfter(move, labels) } : labels
    return labelledFor(now, scope) ? now : undefined
  }

  /** A terminal some Adea scope created: its 32-hex name and the scope labels. */
  function isAdeaTerminal(record: CoreTerminal): boolean {
    const labels = record.labels
    return (
      NAME_PATTERN.test(record.name ?? '') &&
      Boolean(labels[LABEL.account] && labels[LABEL.workspace] && labels[LABEL.node])
    )
  }

  /** Ends a Core terminal for good: restart off, Core's kill, then removed. */
  async function endRecord(
    record: CoreTerminal,
    stillCurrent: () => boolean = () => true
  ): Promise<void> {
    const connection = core.connection()
    const address = record.address
    if (record.state === 'live') {
      // Core closes a kept terminal on an explicit kill, but a program that dies of a signal first
      // would get a shell in its place: restart goes off before the kill.
      if (record.keep) await connection.request('terminal.keep', { terminal: address, keep: false })
      if (!stillCurrent()) return
      await connection.request('terminal.kill', { terminal: address }).catch((error: unknown) => {
        // It finished on its own meanwhile; anything else is a kill that did not happen.
        if (!(error instanceof CoreError && error.kind === 'finished')) throw error
      })
    }
    if (!stillCurrent()) return
    await connection.request('terminal.rm', { terminal: address }).catch((error: unknown) => {
      if (!(error instanceof CoreError && error.kind === 'not_found')) throw error
    })
  }

  /** Drops what this backend keeps for a terminal Core no longer lists (removed by anyone). */
  function forgetTerminal(terminalId: string): void {
    generations.delete(terminalId)
    sizes.delete(terminalId)
    pids.delete(terminalId)
    if (viewers.get(terminalId)?.size === 0) viewers.delete(terminalId)
  }

  function adopt(record: CoreTerminal): AdeaTerminal | undefined {
    const name = record.name ?? ''
    const labels = NAME_PATTERN.test(name) ? ownLabels(record.labels) : undefined
    if (!labels) return undefined
    const runtimeSessionId = labels[LABEL.session]
    const worktreeId = labels[LABEL.worktree]
    const processRecordId = labels[LABEL.process]
    const stored = Number(labels[LABEL.generation])
    if (!runtimeSessionId || !worktreeId || !processRecordId || !Number.isSafeInteger(stored))
      return undefined
    const terminalId = terminalIdFor(name)
    const generation = generations.get(terminalId) ?? stored
    generations.set(terminalId, generation)
    const profile = labels[LABEL.profile]
    return {
      terminalId,
      scope,
      generation,
      runtimeSessionId,
      worktreeId,
      processRecordId,
      ...(profile ? { shellProfileId: profile } : {}),
      core: labels === record.labels ? record : { ...record, labels },
    }
  }

  /** Carried terminals already asked to take their new labels, by Core's address. */
  const relabelled = new Set<string>()

  function labelRequest(terminal: AdeaTerminal, labels: Record<string, string>): void {
    // The mirror is rebuilt while the host is still synchronizing a new connection, before
    // `connection()` hands it out: a label written then is skipped (the next observation writes it)
    // instead of throwing out of the mirror update and failing the whole connection.
    let connection: ReturnType<CoreHost['connection']>
    try {
      connection = core.connection()
    } catch {
      return
    }
    void connection
      .request('terminal.label', { terminal: terminal.core.address, labels })
      .catch(() => undefined)
  }

  function bumpGeneration(terminal: AdeaTerminal, pid: number): void {
    const generation = terminal.generation + 1
    generations.set(terminal.terminalId, generation)
    // Persist both, so a restarted Adea reads the same generation back from
    // Core and can tell a process Core replaced while Adea was closed.
    labelRequest(terminal, { [LABEL.generation]: String(generation), [LABEL.pid]: String(pid) })
    for (const observer of generationObservers) observer(terminal.terminalId, generation)
  }

  // A different pid than the one Adea last saw means Core gave the terminal a
  // fresh process: the old program did not survive. Adea last saw it in memory
  // or, across an app restart, in the terminal's `adea.pid` label.
  function observeProcesses(): void {
    const held = new Set<string>()
    for (const record of core.terminals().values()) {
      const terminal = adopt(record)
      if (!terminal) continue
      held.add(terminal.terminalId)
      const move = carriedFrom(record.labels)
      // Core merges labels. A write that is lost is repeated by the next start, until one lands.
      if (move && !relabelled.has(record.address) && core.state().status === 'ready') {
        relabelled.add(record.address)
        labelRequest(terminal, labelsAfter(move, record.labels))
      }
      const pid = record.pid
      if (record.state !== 'live' || pid == null) continue
      const stored = Number(record.labels[LABEL.pid])
      const known =
        pids.get(terminal.terminalId) ?? (Number.isSafeInteger(stored) ? stored : undefined)
      if (known != null && known !== pid) bumpGeneration(terminal, pid)
      else if (known == null) labelRequest(terminal, { [LABEL.pid]: String(pid) })
      pids.set(terminal.terminalId, pid)
    }
    // Only while connected (a mirror that is resynchronizing lists nothing yet), and only for a
    // terminal the mirror listed before: one just created may not be in it yet.
    if (core.state().status !== 'ready') return
    for (const terminalId of listed) {
      if (held.has(terminalId)) continue
      listed.delete(terminalId)
      forgetTerminal(terminalId)
    }
    for (const terminalId of held) listed.add(terminalId)
  }
  const stopMirror = core.onTerminals(observeProcesses)
  // The mirror can be complete before Core takes a request, with no change after it.
  const stopState =
    carried.length > 0
      ? core.onState((state) => {
          if (state.status === 'ready') observeProcesses()
        })
      : undefined
  observeProcesses()
  const stopEvents = core.onEvent((event) => {
    if (event.type === 'foreground') {
      const record = core.terminals().get(event.terminal)
      const terminal = record && adopt(record)
      if (!terminal) return
      const program = foregroundProgramLabel({ pid: record.pid, foreground: event.data })
      for (const observer of foregroundObservers) {
        try {
          observer({ terminalId: terminal.terminalId, generation: terminal.generation, program })
        } catch {
          /* an observer's failure never breaks the terminal runtime */
        }
      }
      return
    }
    if (event.type === 'status') {
      if (!event.data.reported || !event.data.status) return
      const status = agentStatusFrom(event.data.status)
      const record = core.terminals().get(event.terminal)
      const terminal = record && adopt(record)
      if (!status || !terminal) return
      for (const observer of statusObservers) {
        try {
          observer({ terminalId: terminal.terminalId, generation: terminal.generation, status })
        } catch {
          /* an observer's failure never breaks the terminal runtime */
        }
      }
      return
    }
    if (event.type !== 'finished') return
    const record = core.terminals().get(event.terminal)
    const terminal = record && adopt(record)
    if (!terminal) return
    const exit: TerminalExit = {
      terminalId: terminal.terminalId,
      generation: terminal.generation,
      exitCode: event.data.exit_code,
    }
    for (const observer of exitObservers) {
      try {
        observer(exit)
      } catch {
        /* an observer's failure never breaks the terminal runtime */
      }
    }
  })

  // Without the viewer's colours Core answers every program as a dark terminal, so Vim and agent
  // TUIs draw a dark theme's text on a light pane.
  const viewerDisplay = () => {
    const display = terminalDisplay()
    return display ? { display } : {}
  }
  const stopDisplay = onTerminalDisplay((display) => {
    for (const set of viewers.values()) for (const viewer of set) viewer.stream.display(display)
    for (const pending of [...silent.values(), ...starting.values()])
      void pending.then((stream) => stream.display(display)).catch(() => undefined)
  })

  function requireTerminal(terminalId: string): AdeaTerminal {
    const terminal = backend.get(terminalId)
    if (!terminal)
      throw new CoreError('not_found', 'terminal is not registered on this runtime node')
    return terminal
  }

  function viewerSet(terminalId: string) {
    let set = viewers.get(terminalId)
    if (!set) {
      set = new Set()
      viewers.set(terminalId, set)
    }
    return set
  }

  /** A viewer that shows nothing, one per terminal in `held` until it closes. */
  function unseenViewer(
    terminal: AdeaTerminal,
    held: Map<string, Promise<CoreAttachStream>>
  ): Promise<CoreAttachStream> {
    let opening = held.get(terminal.terminalId)
    if (!opening) {
      opening = core
        .connection()
        .attach(
          {
            terminal: terminal.core.address,
            ...(sizes.get(terminal.terminalId) ?? {
              cols: terminal.core.cols,
              rows: terminal.core.rows,
            }),
            ...viewerDisplay(),
          },
          {
            onData: () => undefined,
            onClose: () => held.delete(terminal.terminalId),
          }
        )
        .then((attached) => attached.stream)
      held.set(terminal.terminalId, opening)
      opening.catch(() => held.delete(terminal.terminalId))
    }
    return opening
  }

  const silentWriter = (terminal: AdeaTerminal) => unseenViewer(terminal, silent)

  /**
   * The stream a keystroke goes out on: the newest viewer; else a viewer still attaching (a pane
   * that is opening), once it is up; else a silent one. Waiting for the opening viewer keeps all of
   * a burst on one Core channel: typed bytes split between a silent attach and the viewer that
   * came up meanwhile reached the program out of order, which on a machine over SSH (attach takes
   * seconds) showed as fragments and a lost Enter (adea#342).
   */
  async function writerFor(terminal: AdeaTerminal): Promise<CoreAttachStream> {
    const newest = [...(viewers.get(terminal.terminalId) ?? [])].at(-1)
    if (newest) return newest.stream
    const opening = attaching.get(terminal.terminalId)
    if (opening && opening.size > 0) {
      await Promise.allSettled(opening)
      const attached = [...(viewers.get(terminal.terminalId) ?? [])].at(-1)
      if (attached) return attached.stream
    }
    return silentWriter(terminal)
  }

  const backend: TerminalBackend = {
    health: () => {
      const status = core.state().status
      return status === 'ready' ? 'healthy' : status === 'unavailable' ? 'faulted' : 'degraded'
    },
    async observeSessionProcesses(runtimeSessionId, worktreeId) {
      if (process.platform !== 'darwin' && process.platform !== 'linux') {
        throw new CoreError(
          'process_inventory_unsupported',
          'Terminal metrics require a macOS or Linux host'
        )
      }
      await core.ready
      const connection = core.connection()
      const labels = {
        [LABEL.account]: scope.accountId,
        [LABEL.workspace]: scope.workspaceId,
        [LABEL.node]: scope.runtimeNodeId,
        [LABEL.session]: runtimeSessionId,
        ...(worktreeId === undefined ? {} : { [LABEL.worktree]: worktreeId }),
      }
      const list = () =>
        connection.request<{ terminals: CoreTerminal[] }>('terminal.list', { labels })
      const status = () =>
        connection.request<{ holders: readonly { pid: number; instance: string }[] }>(
          'server.status'
        )
      const { terminals } = await list()
      const candidates = new Map<number, AdeaTerminal>()
      for (const record of terminals) {
        const pid = record.pid
        if (
          record.state !== 'live' ||
          record.reason === 'spawn_pending' ||
          !/^t\d+$/.test(record.address) ||
          pid == null ||
          !Number.isSafeInteger(pid) ||
          pid <= 0
        )
          continue
        const terminal = adopt(record)
        const current = terminal && backend.get(terminal.terminalId)
        if (
          !terminal ||
          current?.core.pid !== pid ||
          terminal.runtimeSessionId !== runtimeSessionId ||
          (worktreeId !== undefined && terminal.worktreeId !== worktreeId)
        )
          continue
        candidates.set(pid, terminal)
      }
      if (candidates.size === 0) return []

      // The PTY holder is separate from the Core daemon. A local PID alone
      // does not prove it still belongs to the holder that owns the session.
      const before = await status()
      const holderByPid = new Map(before.holders.map((holder) => [holder.pid, holder.instance]))
      const native = await observeNativeTerminalProcesses([...candidates.keys()])
      const [current, after] = await Promise.all([list(), status()])
      const currentByAddress = new Map(current.terminals.map((record) => [record.address, record]))
      const currentHolders = new Map(after.holders.map((holder) => [holder.pid, holder.instance]))
      const result: TerminalProcessObservation[] = []
      for (const [pid, terminal] of candidates) {
        const process = native.get(pid)
        if (!process) continue
        const instance = holderByPid.get(process.parentPid)
        const record = currentByAddress.get(terminal.core.address)
        const mirror = backend.get(terminal.terminalId)
        if (
          instance === undefined ||
          instance !== currentHolders.get(process.parentPid) ||
          record?.pid !== pid ||
          record.state !== 'live' ||
          record.reason === 'spawn_pending' ||
          record.created_ms !== terminal.core.created_ms ||
          record.name !== terminal.core.name ||
          record.labels[LABEL.process] !== terminal.processRecordId ||
          record.labels[LABEL.worktree] !== terminal.worktreeId ||
          mirror?.core.pid !== pid ||
          mirror.generation !== terminal.generation
        )
          continue
        result.push({
          record: {
            id: terminal.processRecordId,
            scope,
            runtimeSessionId,
            worktreeId: terminal.worktreeId,
            ownerKind: 'terminal',
            ownerId: terminal.terminalId,
            pid,
            startIdentity: process.started,
            executableIdentity: process.executable,
            processGroupIdentity: process.group,
            generation: terminal.generation,
            state: 'running',
          },
          sample: process.sample,
        })
      }
      return result
    },
    async create(spec) {
      const labels: Record<string, string> = {
        [LABEL.account]: scope.accountId,
        [LABEL.workspace]: scope.workspaceId,
        [LABEL.node]: scope.runtimeNodeId,
        [LABEL.session]: spec.binding.runtimeSessionId,
        [LABEL.worktree]: spec.binding.worktreeId,
        [LABEL.process]: spec.binding.processRecordId,
        [LABEL.generation]: '1',
        ...(spec.binding.shellProfileId ? { [LABEL.profile]: spec.binding.shellProfileId } : {}),
      }
      const record = await core.connection().request<CoreTerminal>('terminal.run', {
        // Core runs on the computer, beside this app's sandbox where it has one.
        argv: spec.machine ? spec.argv : spec.argv.map(forHost),
        name: coreNameFor(spec.terminalId),
        cwd: spec.machine ? spec.cwd : forHost(spec.cwd),
        keep: spec.keep,
        labels,
        ...(spec.machine ? { on: spec.machine } : {}),
        env: forCore(spec.machine, {
          // A machine's shell has its own locale.
          ...(spec.machine ? {} : terminalLocaleEnv()),
          ...terminalAppearanceEnv(),
          ...(process.env.ADEA_DEV_CONTROL_SOCKET
            ? { ADEA_DEV_CONTROL_SOCKET: process.env.ADEA_DEV_CONTROL_SOCKET }
            : {}),
          ...(process.env.ADEA_DEV_CLI ? { ADEA_DEV_CLI: process.env.ADEA_DEV_CLI } : {}),
          ...(process.env.ADEA_DEV_WORKTREE_PATH
            ? { ADEA_DEV_WORKTREE_PATH: process.env.ADEA_DEV_WORKTREE_PATH }
            : {}),
          ...spec.env,
          TERM: 'xterm-256color',
          COLORTERM: 'truecolor',
          TERM_PROGRAM: 'Adea',
        }),
      })
      generations.set(spec.terminalId, 1)
      sizes.set(spec.terminalId, { cols: spec.cols, rows: spec.rows })
      const terminal = adopt(record)
      if (!terminal) throw new CoreError('invalid_params', 'Core did not return the new terminal')
      if (record.pid != null) {
        pids.set(spec.terminalId, record.pid)
        labelRequest(terminal, { [LABEL.pid]: String(record.pid) })
      }
      // Core learns the colours from a viewer only. A program that asks as it starts, before its
      // pane attaches, was answered as in a dark terminal.
      if (terminalDisplay()) void unseenViewer(terminal, starting).catch(() => undefined)
      // The new terminal's size is the viewer's, applied when the first viewer attaches.
      return terminal
    },
    // In the order the terminals were made, not Core's mirror order: the mirror is rebuilt from
    // Core's snapshot on every (re)connection, and a list in that order changed between reads and
    // across a relaunch. A location names its terminals by position ("Terminal 1"), so a reorder
    // renamed them and moved the button under a click (adea#346).
    list: () => {
      const terminals: AdeaTerminal[] = []
      for (const record of core.terminals().values()) {
        const terminal = adopt(record)
        if (terminal) terminals.push(terminal)
      }
      return terminals.toSorted(byCreation)
    },
    get: (terminalId) => {
      // The mirror is keyed by Core's address; the Adea id is the Core name.
      const name = coreNameFor(terminalId)
      for (const record of core.terminals().values()) {
        if (record.name === name) return adopt(record)
      }
      return undefined
    },
    async attach(terminalId, handlers, options) {
      const terminal = requireTerminal(terminalId)
      // Core's size for a terminal nobody views is its headless default (200x120), not the size the
      // last viewer left: after a relaunch only a resize sent before the attach (the pane's own,
      // see runtime-connection.ts) makes the first paint land at the pane's size (#348 Q36).
      const view = sizes.get(terminalId) ?? { cols: terminal.core.cols, rows: terminal.core.rows }
      const viewer = { cols: view.cols, rows: view.rows } as {
        stream: CoreAttachStream
        cols: number
        rows: number
      }
      const shown = viewerDisplay()
      const opening = core.connection().attach(
        {
          terminal: terminal.core.address,
          cols: view.cols,
          rows: view.rows,
          ...(options?.history ? { history: options.history } : {}),
          ...shown,
        },
        {
          onData: handlers.onData,
          onClose: (close) => {
            viewers.get(terminalId)?.delete(viewer)
            handlers.onClose(close)
          },
          manualCredit: handlers.manualCredit === true,
        }
      )
      // Until Core answers, input for this terminal waits for this viewer (see writerFor).
      let pending = attaching.get(terminalId)
      if (!pending) {
        pending = new Set()
        attaching.set(terminalId, pending)
      }
      pending.add(opening)
      let attached: Awaited<typeof opening>
      try {
        attached = await opening
        viewer.stream = attached.stream
        viewerSet(terminalId).add(viewer)
        // A resize or a theme change while Core was still answering found no viewer to tell.
        const size = sizes.get(terminalId)
        if (size && (size.cols !== view.cols || size.rows !== view.rows)) {
          viewer.cols = size.cols
          viewer.rows = size.rows
          viewer.stream.resize(size.cols, size.rows)
        }
        const { display } = viewerDisplay()
        if (display && display !== shown.display) viewer.stream.display(display)
        // This viewer has told Core the colours; the one the terminal started with is done.
        const first = starting.get(terminalId)
        starting.delete(terminalId)
        void first?.then((stream) => stream.detach()).catch(() => undefined)
      } finally {
        pending.delete(opening)
        if (pending.size === 0 && attaching.get(terminalId) === pending)
          attaching.delete(terminalId)
      }
      return {
        write: (bytes) => attached.stream.write(bytes),
        resize: (cols, rows) => {
          viewer.cols = cols
          viewer.rows = rows
          attached.stream.resize(cols, rows)
        },
        credit: (bytes) => attached.stream.credit(bytes),
        detach: () => {
          viewers.get(terminalId)?.delete(viewer)
          attached.stream.detach()
        },
      }
    },
    async write(terminalId, bytes) {
      const terminal = requireTerminal(terminalId)
      // Each write starts after the one before it settled, failed or not, so a write that waits
      // for a stream never lets a later one overtake it.
      const previous = writes.get(terminalId) ?? Promise.resolve()
      const next = previous.then(async () => {
        const stream = await writerFor(terminal)
        stream.write(bytes)
      })
      const settled = next.catch(() => undefined)
      writes.set(terminalId, settled)
      void settled.then(() => {
        if (writes.get(terminalId) === settled) writes.delete(terminalId)
      })
      await next
    },
    resize(terminalId, cols, rows) {
      requireTerminal(terminalId)
      sizes.set(terminalId, { cols, rows })
      for (const viewer of viewers.get(terminalId) ?? []) {
        viewer.cols = cols
        viewer.rows = rows
        viewer.stream.resize(cols, rows)
      }
    },
    async interrupt(terminalId) {
      const terminal = requireTerminal(terminalId)
      // Core watches the program for a reaction for up to 10 s by default; the
      // key press itself is immediate and the screen shows the effect, so the
      // caller is not held for the watch.
      await core
        .connection()
        .request('terminal.interrupt', { terminal: terminal.core.address, timeout: 0 })
    },
    async kill(terminalId) {
      const terminal = requireTerminal(terminalId)
      await core.connection().request('terminal.kill', { terminal: terminal.core.address })
    },
    async end(terminalId, expectedGeneration) {
      const terminal = backend.get(terminalId)
      if (!terminal) return
      const stillCurrent = () => {
        const current = backend.get(terminalId)
        if (!current) return false
        if (current.generation !== expectedGeneration)
          throw new CoreError(
            'stale_generation',
            'The terminal changed. Confirm the current terminal.'
          )
        return true
      }
      if (expectedGeneration !== undefined && !stillCurrent()) return
      await endRecord(terminal.core, expectedGeneration === undefined ? undefined : stillCurrent)
      forgetTerminal(terminalId)
      listed.delete(terminalId)
      viewers.delete(terminalId)
    },
    async read(terminalId, lines) {
      const terminal = requireTerminal(terminalId)
      const result = await core.connection().request<{ text: string }>('terminal.read', {
        terminal: terminal.core.address,
        lines,
      })
      return result.text
    },
    onExit: (callback) => {
      exitObservers.add(callback)
      return () => exitObservers.delete(callback)
    },
    status: (terminalId) => {
      const record = backend.get(terminalId)?.core
      return record?.reported && record.status ? agentStatusFrom(record.status) : undefined
    },
    onStatus: (callback) => {
      statusObservers.add(callback)
      return () => statusObservers.delete(callback)
    },
    onGenerationChange: (callback) => {
      generationObservers.add(callback)
      return () => generationObservers.delete(callback)
    },
    onForeground: (callback) => {
      foregroundObservers.add(callback)
      return () => foregroundObservers.delete(callback)
    },
    otherScopeLiveCount: () => {
      let count = 0
      for (const record of core.terminals().values())
        if (record.state === 'live' && isAdeaTerminal(record) && !ownLabels(record.labels))
          count += 1
      return count
    },
    async endOtherScopeTerminals() {
      let ended = 0
      for (const record of core.terminals().values()) {
        if (!isAdeaTerminal(record) || ownLabels(record.labels)) continue
        try {
          await endRecord(record)
          ended += 1
        } catch {
          // One terminal that cannot be ended never stops the rest.
        }
      }
      return ended
    },
    livePids: () =>
      [...core.terminals().values()].flatMap((record) =>
        record.state === 'live' && record.pid != null && isAdeaTerminal(record) ? [record.pid] : []
      ),
    heldTerminalIds: () => {
      const ids = new Set<string>()
      for (const record of core.terminals().values())
        if (isAdeaTerminal(record)) ids.add(terminalIdFor(record.name as string))
      return ids
    },
    dispose() {
      stopMirror()
      stopState?.()
      stopEvents()
      stopDisplay()
      for (const set of viewers.values()) for (const viewer of set) viewer.stream.detach()
      viewers.clear()
      for (const pending of [...silent.values(), ...starting.values()])
        void pending.then((stream) => stream.detach()).catch(() => undefined)
      silent.clear()
      starting.clear()
    },
  }
  return backend
}
