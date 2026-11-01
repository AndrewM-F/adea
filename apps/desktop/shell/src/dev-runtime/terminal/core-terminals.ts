// Adea's terminal domain over Herdr Core. Core owns the PTYs, processes,
// screens and history; this module owns what Core does not know: which Adea
// scope, runtime session and worktree a terminal belongs to, and the
// (terminalId, generation) identity the rest of the Dev Runtime binds to.
//
// The binding lives in the terminal's Core labels and its 32-hex Core name, so
// it survives an app restart: a terminal that kept running while Adea was
// closed is found again by its labels, and is visible only to the scope that
// created it. Nothing here is a second source of truth for process state.
import type { Scope } from '../../../../../../packages/types/src/dev-runtime'
import {
  CoreError,
  type CoreAttachStream,
  type CoreHost,
  type CoreStreamClose,
  type CoreTerminal,
} from '../../herdr-core'

const LABEL = {
  account: 'adea.account',
  workspace: 'adea.workspace',
  node: 'adea.node',
  session: 'adea.session',
  worktree: 'adea.worktree',
  generation: 'adea.generation',
  process: 'adea.process',
  profile: 'adea.profile',
} as const

const NAME_PATTERN = /^[0-9a-f]{32}$/

/** The Core name of an Adea terminal id (a UUID without its hyphens: Core names are at most 32 characters). */
export function coreNameFor(terminalId: string): string {
  return terminalId.replaceAll('-', '')
}

function terminalIdFor(name: string): string {
  return `${name.slice(0, 8)}-${name.slice(8, 12)}-${name.slice(12, 16)}-${name.slice(16, 20)}-${name.slice(20)}`
}

export type TerminalBinding = Readonly<{
  runtimeSessionId: string
  worktreeId: string
  processRecordId: string
  shellProfileId?: string
}>

/** An Adea terminal: its binding, current generation and Core's record of the process. */
export type AdeaTerminal = TerminalBinding &
  Readonly<{ terminalId: string; scope: Scope; generation: number; core: CoreTerminal }>

export type TerminalExit = Readonly<{
  terminalId: string
  generation: number
  /** The observed exit code; null when the process ended by signal. */
  exitCode: number | null
}>

export type ViewerHandlers = Readonly<{
  onData: (bytes: Uint8Array) => void
  onClose: (close: CoreStreamClose) => void
}>

export type TerminalViewer = Readonly<{
  write: (bytes: Uint8Array) => void
  resize: (cols: number, rows: number) => void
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
  }): Promise<AdeaTerminal>
  list(): readonly AdeaTerminal[]
  get(terminalId: string): AdeaTerminal | undefined
  /** Attaches a viewer at the terminal's last requested size; Core paints the current screen first, then streams live output. */
  attach(terminalId: string, handlers: ViewerHandlers): Promise<TerminalViewer>
  /** Sends keystrokes through the newest viewer, opening a silent one when none is attached. */
  write(terminalId: string, bytes: Uint8Array): Promise<void>
  resize(terminalId: string, cols: number, rows: number): void
  interrupt(terminalId: string): Promise<void>
  kill(terminalId: string): Promise<void>
  /** The screen and up to `lines` lines of history, as text. */
  read(terminalId: string, lines: number): Promise<string>
  onExit(callback: (exit: TerminalExit) => void): () => void
  /** A terminal got a new process (a kept shell replaced a lost program): old-generation work must stop. */
  onGenerationChange(callback: (terminalId: string, generation: number) => void): () => void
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
        incompatible: 'unavailable',
        binary_missing: 'unavailable',
        invalid_params: 'invalid_state',
        name_taken: 'invalid_state',
        finished: 'invalid_state',
      }[error.kind] ?? 'invalid_state'
    return { code, message: error.message }
  }
  return { code: 'unavailable', message: error instanceof Error ? error.message : String(error) }
}

export function createTerminalBackend(input: { core: CoreHost; scope: Scope }): TerminalBackend {
  const { core, scope } = input
  const generations = new Map<string, number>()
  const exitObservers = new Set<(exit: TerminalExit) => void>()
  const generationObservers = new Set<(terminalId: string, generation: number) => void>()
  const viewers = new Map<string, Set<{ stream: CoreAttachStream; cols: number; rows: number }>>()
  const silent = new Map<string, Promise<CoreAttachStream>>()
  // Core has no size at creation; the size the client asked for is applied at attach.
  const sizes = new Map<string, Readonly<{ cols: number; rows: number }>>()
  const pids = new Map<string, number | null | undefined>()

  function inScope(labels: Readonly<Record<string, string>>): boolean {
    return (
      labels[LABEL.account] === scope.accountId &&
      labels[LABEL.workspace] === scope.workspaceId &&
      labels[LABEL.node] === scope.runtimeNodeId
    )
  }

  function adopt(record: CoreTerminal): AdeaTerminal | undefined {
    const name = record.name ?? ''
    if (!NAME_PATTERN.test(name) || !inScope(record.labels)) return undefined
    const labels = record.labels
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
      core: record,
    }
  }

  function bumpGeneration(terminal: AdeaTerminal): void {
    const generation = terminal.generation + 1
    generations.set(terminal.terminalId, generation)
    // Persist so a restarted Adea reads the same generation back from Core.
    void core
      .connection()
      .request('terminal.label', {
        terminal: coreNameFor(terminal.terminalId),
        labels: { [LABEL.generation]: String(generation) },
      })
      .catch(() => undefined)
    for (const observer of generationObservers) observer(terminal.terminalId, generation)
  }

  // A new pid on a terminal we already knew means Core gave it a fresh process.
  function observeProcesses(): void {
    for (const record of core.terminals().values()) {
      const terminal = adopt(record)
      if (!terminal) continue
      const known = pids.get(terminal.terminalId)
      const pid = record.pid
      if (record.state === 'live' && pid != null) {
        if (known != null && known !== pid) bumpGeneration(terminal)
        pids.set(terminal.terminalId, pid)
      }
    }
  }
  const stopMirror = core.onTerminals(observeProcesses)
  const stopEvents = core.onEvent((event) => {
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

  async function silentWriter(terminal: AdeaTerminal): Promise<CoreAttachStream> {
    let opening = silent.get(terminal.terminalId)
    if (!opening) {
      opening = core
        .connection()
        .attach(
          {
            terminal: coreNameFor(terminal.terminalId),
            ...(sizes.get(terminal.terminalId) ?? {
              cols: terminal.core.cols,
              rows: terminal.core.rows,
            }),
          },
          {
            onData: () => undefined,
            onClose: () => silent.delete(terminal.terminalId),
          }
        )
        .then((attached) => attached.stream)
      silent.set(terminal.terminalId, opening)
      opening.catch(() => silent.delete(terminal.terminalId))
    }
    return opening
  }

  const backend: TerminalBackend = {
    health: () => {
      const status = core.state().status
      return status === 'ready' ? 'healthy' : status === 'unavailable' ? 'faulted' : 'degraded'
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
        argv: spec.argv,
        name: coreNameFor(spec.terminalId),
        cwd: spec.cwd,
        keep: spec.keep,
        labels,
        env: { TERM: 'xterm-256color', COLORTERM: 'truecolor', TERM_PROGRAM: 'Adea' },
      })
      generations.set(spec.terminalId, 1)
      sizes.set(spec.terminalId, { cols: spec.cols, rows: spec.rows })
      if (record.pid != null) pids.set(spec.terminalId, record.pid)
      const terminal = adopt(record)
      if (!terminal) throw new CoreError('invalid_params', 'Core did not return the new terminal')
      // The new terminal's size is the viewer's, applied when the first viewer attaches.
      return terminal
    },
    list: () => {
      const terminals: AdeaTerminal[] = []
      for (const record of core.terminals().values()) {
        const terminal = adopt(record)
        if (terminal) terminals.push(terminal)
      }
      return terminals
    },
    get: (terminalId) => {
      const record = core.terminals().get(coreNameFor(terminalId))
      return record && adopt(record)
    },
    async attach(terminalId, handlers) {
      const terminal = requireTerminal(terminalId)
      const view = sizes.get(terminalId) ?? { cols: terminal.core.cols, rows: terminal.core.rows }
      const viewer = { cols: view.cols, rows: view.rows } as {
        stream: CoreAttachStream
        cols: number
        rows: number
      }
      const attached = await core.connection().attach(
        { terminal: coreNameFor(terminal.terminalId), cols: view.cols, rows: view.rows },
        {
          onData: handlers.onData,
          onClose: (close) => {
            viewers.get(terminalId)?.delete(viewer)
            handlers.onClose(close)
          },
        }
      )
      viewer.stream = attached.stream
      viewerSet(terminalId).add(viewer)
      return {
        write: (bytes) => attached.stream.write(bytes),
        resize: (cols, rows) => {
          viewer.cols = cols
          viewer.rows = rows
          attached.stream.resize(cols, rows)
        },
        detach: () => {
          viewers.get(terminalId)?.delete(viewer)
          attached.stream.detach()
        },
      }
    },
    async write(terminalId, bytes) {
      const terminal = requireTerminal(terminalId)
      const newest = [...(viewers.get(terminalId) ?? [])].at(-1)
      const stream = newest?.stream ?? (await silentWriter(terminal))
      stream.write(bytes)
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
      await core
        .connection()
        .request('terminal.interrupt', { terminal: coreNameFor(terminal.terminalId) })
    },
    async kill(terminalId) {
      const terminal = requireTerminal(terminalId)
      await core
        .connection()
        .request('terminal.kill', { terminal: coreNameFor(terminal.terminalId) })
    },
    async read(terminalId, lines) {
      const terminal = requireTerminal(terminalId)
      const result = await core
        .connection()
        .request<{ text: string }>('terminal.read', {
          terminal: coreNameFor(terminal.terminalId),
          lines,
        })
      return result.text
    },
    onExit: (callback) => {
      exitObservers.add(callback)
      return () => exitObservers.delete(callback)
    },
    onGenerationChange: (callback) => {
      generationObservers.add(callback)
      return () => generationObservers.delete(callback)
    },
    dispose() {
      stopMirror()
      stopEvents()
      for (const set of viewers.values()) for (const viewer of set) viewer.stream.detach()
      viewers.clear()
      for (const pending of silent.values())
        void pending.then((stream) => stream.detach()).catch(() => undefined)
      silent.clear()
    },
  }
  return backend
}
