// This computer's Pi Roam while the person has it turned on: installs the release, starts the
// profile's instance (roam-selected-host.ts), signs in, maps the workspace to a place in it, and
// keeps one bridge open. Nothing can run an agent before every start-up step has passed.
//
// Roam works on after its page is gone, so it must never outlive Adea with a run in it: the bridge
// stops every run and then Roam when its stdin closes, whether Adea quit, was turned off or died.
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

import { writeFileDurably } from '../durable-file'
import type { Scope } from '../dev-runtime/channel/identity'
import type { RoamSession } from '../local-agent/roam-routes'
import { captureOutput } from '../supervision/capture'
import { buildComponentEnv } from '../supervision/process-adapter'
import { createRoamBridgeProcess } from './roam-bridge-process'
import type { LocalRoamHostBinding } from './roam-identity-binding'
import { roamReleaseCommand, type StagedRoamRelease } from './roam-release'
import { createPaidChat } from './roam-paid-chat'
import type { RoamWorkspaceLaunch } from './roam-workspace-launch'
import type { RoamHostAction, RoamHostStatus } from '../../../../../packages/types/src/roam/host'

type SelectedHost = Readonly<{
  currentHost: () => LocalRoamHostBinding | undefined
  refresh: () => Promise<LocalRoamHostBinding | undefined>
  start: () => Promise<LocalRoamHostBinding | undefined>
  stop: () => Promise<boolean>
  dispose: () => void
}>

type InstallStatus = Readonly<{
  state: string
  phase?: RoamHostStatus['phase']
  receivedBytes?: number
  totalBytes?: number
}>

type Options = Readonly<{
  /** The profile's data directory, by its real path. */
  dataDir: string
  profile: string | null
  runtime: Readonly<{
    status: () => InstallStatus
    ensure: (input?: Readonly<{ reinstall?: boolean }>) => Promise<StagedRoamRelease>
    cancel: () => void
  }>
  /** The bridge file, ready to run on this release's Node. */
  bridge: (release: StagedRoamRelease) => string
  host: (release: StagedRoamRelease) => SelectedHost | undefined
  /** The person's saved choice, read by this shell itself, or a default that has begun. */
  wanted: () => boolean
  /** On without a choice of the person's. */
  byDefault?: () => boolean
  /** The first need of a Roam that is on by default. */
  begin?: () => void
  /** The workspace whose chats run here on the person's own account, or undefined when the active
   * one is paid for or governed by somebody else. */
  scope: () => Scope | undefined
  capUsd: (workspaceId: string) => number
  /** Workspaces that pay for their own chats. Left out, none do. One of the person's own is never
   * paid for this way, whatever this says. */
  paid?:
    | Pick<RoamWorkspaceLaunch, 'sync' | 'scope' | 'pays' | 'provide' | 'openChat' | 'bindChat'>
    | undefined
  /** A workspace shared with others, whose groups the person's own account answers. Roam then runs
   * the place of `home`, their personal workspace, for closed sessions only (roam-closed-session.ts):
   * nothing else of it is reachable while the shared one is open. Left out, none are. */
  closed?: () => Readonly<{ scope: Scope; home: string }> | undefined
  /** Asks again for the right to run here when it lapses within this time, or already has. */
  renew?: (withinMs: number) => Promise<void>
  /** How often it is renewed while Roam is turned on. */
  renewMs?: number
  /** How long Roam may take to get ready once it is installed, over all tries. */
  startMs?: number
  log?: (line: string) => void
}>

/** The step that changes the workspace's own place, so that it is refused when the place is gone. */
const PLACE_STEP = 'modelTools.prepare'
/** What it says for a place that was removed, and for one that was archived. */
const GONE: ReadonlySet<string> = new Set(['not_found', 'forbidden'])

/** Every unsafe default of Roam, put right before an agent can run. Each is safe to repeat and
 * keeps what the person chose later. One that fails keeps agents off. */
const STARTUP_STEPS: readonly Readonly<{ op: string; input: (place: string) => unknown }>[] = [
  { op: PLACE_STEP, input: (workspace) => ({ workspace }) },
  { op: 'agentMessages.prepare', input: () => ({}) },
  { op: 'placeTools.prepare', input: () => ({}) },
]

/** A first start is slow: a system's scan of new files alone has taken a minute and a half. */
const START_MS = 180_000
/** The right to run in an account's workspace lasts a day, so an hour offline costs nothing. */
const RENEW_MS = 60 * 60_000
/** A renewal that gets no answer must not hold up a stop for longer. */
const RENEW_WAIT_MS = 10_000
/** Ending the terminals must not hold up turning Roam off for longer, as on a machine that is away. */
const TERMINALS_MS = 10_000
const RETRY_MS = 1_000
const RETRY_LIMIT_MS = 30_000
const OWNER_LINK = /http:\/\/127\.0\.0\.1:(\d{1,5})(\/_pi-roam\/sign-in\/owner\/)#([^\s#]+)/

class RoamFailure extends Error {
  constructor(readonly code: string) {
    super(code)
  }
}

type KeptTerminal = Readonly<{ kept: string; exitCode: number | null }>

type Run = {
  readonly scope: Scope
  /** The workspace pays, through its endpoint. It never changes while this runs. */
  readonly paid: boolean
  /** Only closed sessions may use it, for a workspace shared with others. */
  readonly closed: boolean
  /** The workspace whose place and spending limit it has. Another than the open one when closed. */
  readonly home: string
  readonly key: string
  readonly life: AbortController
  bridge: ReturnType<typeof createRoamBridgeProcess> | undefined
  host: SelectedHost | undefined
  /** Stops this instance without asking first what it is doing: one that is starting has no launch
   * to check yet. */
  halt: (() => Promise<boolean>) | undefined
  /** Whether a bridge of this start has answered, and so stops the runs and Roam when it closes. */
  answered: boolean
  ready: boolean
  done: Promise<void>
}

const scopeKey = (scope: Scope) =>
  [scope.accountId, scope.workspaceId, scope.runtimeNodeId].join('\n')
const nameOf = (workspaceId: string) =>
  createHash('sha256').update(workspaceId).digest('hex').slice(0, 16)
const notReady = { error: { code: 'unavailable', reason: 'starting' } } as const

function env() {
  const runtimeDir = process.env.XDG_RUNTIME_DIR
  return buildComponentEnv(process.env, runtimeDir ? { XDG_RUNTIME_DIR: runtimeDir } : {})
}

function privateFolder(...parts: [string, ...string[]]): string {
  const path = join(...parts)
  mkdirSync(path, { recursive: true, mode: 0o700 })
  return path
}

function pause(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer)
      signal.removeEventListener('abort', done)
      resolve()
    }
    const timer = setTimeout(done, ms)
    signal.addEventListener('abort', done, { once: true })
    if (signal.aborted) done()
  })
}

/**
 * The workspace whose chats run in this computer's Roam, on the person's own account. Two rules, and
 * the second one never follows from a default: the computer's own workspace, and the signed-in
 * person's personal workspace when they turned Roam on themselves. A shared workspace can be paid
 * for or governed by somebody else, so its chats stay on the Pi host.
 */
export function roamScope(
  identity: Readonly<{
    identityKind: () => string
    personalWorkspace: () => boolean
    currentScope: () => Scope
  }>,
  turnedOn: () => boolean
): Scope | undefined {
  const own = identity.identityKind() === 'guest' || (turnedOn() && identity.personalWorkspace())
  return own ? identity.currentScope() : undefined
}

/** Whether a Roam that is on by default was needed yet. Its download is large, so it waits for the
 * first chat it could run or for the person to look at it in Settings, and then goes on by itself. */
export function roamBegun(dataDir: string, log?: (line: string) => void) {
  const file = join(dataDir, 'roam-begun')
  let begun = existsSync(file)
  return {
    begun: () => begun,
    begin(): void {
      begun = true
      try {
        writeFileDurably(file, '', { mode: 0o600, directoryMode: 0o700 })
      } catch {
        // It holds until Adea quits; the next need asks again.
        log?.('desktop shell: Pi Roam begin not saved')
      }
    },
  }
}

/** The right to run here as the desktop's identity knows it, and how it is asked for again. Without a
 * choice (`undefined`) Roam is on in the computer's own workspace only. */
export function roamRight(
  identity: Parameters<typeof roamScope>[0] &
    Readonly<{ renewMembership: (withinMs: number) => Promise<void> }>,
  choice: () => boolean | undefined,
  first: Pick<ReturnType<typeof roamBegun>, 'begun' | 'begin'>
): Pick<Options, 'wanted' | 'scope' | 'renew' | 'byDefault' | 'begin'> {
  const turnedOn = () => choice() === true
  const byDefault = () => choice() === undefined && identity.identityKind() === 'guest'
  return {
    wanted: () => turnedOn() || (byDefault() && first.begun()),
    scope: () => roamScope(identity, turnedOn),
    renew: (withinMs) => identity.renewMembership(withinMs),
    byDefault,
    begin: first.begin,
  }
}

export function createRoamOwner(options: Options) {
  const { runtime, dataDir } = options
  const instance = join(dataDir, 'roam', options.profile ?? 'default')
  let run: Run | undefined
  /** The workspace to be served, also while an earlier start is still being stopped. */
  let serving: string | undefined
  let work: Promise<void> = Promise.resolve()
  let closed = false
  let reinstall = false
  let state: RoamHostStatus['state'] = 'off'
  let code: string | undefined

  function set(next: RoamHostStatus['state'], reason?: string): void {
    if (state !== next || code !== reason)
      options.log?.(`desktop shell: Pi Roam ${next}${reason ? ` (${reason})` : ''}`)
    state = next
    code = reason
  }

  /** Places made here, also while their list could not be written: each is made once. */
  const made = new Map<string, string>()
  /** Which place in Roam each workspace has. Kept with the instance: both are of no use alone. */
  function places(): Record<string, string> {
    try {
      const value = JSON.parse(readFileSync(join(instance, 'adea-places.json'), 'utf8')) as unknown
      if (value === null || typeof value !== 'object' || Array.isArray(value))
        throw new Error('not a list of places')
      return value as Record<string, string>
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {}
      // Making new places over an unreadable file would hide every chat the old ones hold.
      throw new RoamFailure('places_unreadable')
    }
  }

  /** The credential stays in this process and the bridge's: any later start gets a new one. */
  async function signIn(command: readonly [string, string], port: number): Promise<string> {
    const { exitCode, stdout } = await captureOutput(
      [...command, 'start', '--port', '0', '--dir', instance],
      { timeoutMs: START_MS, maxBytes: 64 * 1024, env: env(), windowsHide: true }
    )
    const link = OWNER_LINK.exec(stdout)
    if (exitCode !== 0 || !link || Number(link[1]) !== port) throw new RoamFailure('sign_in_failed')
    const answer = await fetch(`http://127.0.0.1:${port}${link[2]}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token: link[3] }),
      redirect: 'error',
      signal: AbortSignal.timeout(START_MS),
    })
    const body = (await answer.json().catch(() => undefined)) as { token?: unknown } | undefined
    if (!answer.ok || typeof body?.token !== 'string') throw new RoamFailure('sign_in_failed')
    return body.token
  }

  async function bring(current: Run): Promise<void> {
    const { scope, life } = current
    const workspaceId = current.home
    set('installing')
    // Asked for once: a replacement that failed leaves the copy that was here, and it may still work.
    const asked = reinstall ? { reinstall } : {}
    reinstall = false
    const release = await runtime.ensure(asked).catch((error: unknown) => {
      const known = (error as { code?: unknown }).code
      throw new RoamFailure(typeof known === 'string' ? known : 'install_failed')
    })
    if (life.signal.aborted) return
    set('starting')
    const platform = process.platform as Parameters<typeof roamReleaseCommand>[0]
    const command = roamReleaseCommand(platform, release.releaseRoot, release.layout)
    const [node, cli] = command
    const script = options.bridge(release)
    const host = options.host(release)
    if (!host) throw new RoamFailure('unsupported')
    current.host = host
    // An entry that a crash left behind. A paid one is set once Roam has started: a first start
    // takes only an empty folder.
    if (!current.paid) provide(undefined)
    current.halt = async () => {
      const { exitCode } = await captureOutput(
        [...command, 'stop', '--wait', '10', '--dir', instance],
        { timeoutMs: START_MS, maxBytes: 64 * 1024, env: env(), windowsHide: true }
      ).catch(() => ({ exitCode: 1 }))
      return exitCode === 0
    }
    let credential: Readonly<{ generation: string; value: string }> | undefined
    let place: string | undefined
    /** The limit that the last bridge was opened with. */
    let capUsd: number | undefined
    const target = async (nativeWorkspaceId: string) => {
      if (life.signal.aborted) return undefined
      let bound = await host.refresh()
      if (life.signal.aborted) return undefined
      bound ??= await host.start()
      if (!bound || life.signal.aborted) return undefined
      if (credential?.generation !== bound.generation)
        credential = {
          generation: bound.generation,
          value: await signIn(command, bound.port),
        }
      if (current.paid) provide(scope)
      const { value } = credential
      capUsd = options.capUsd(workspaceId)
      return {
        command: [node, script] as const,
        cwd: instance,
        env: env(),
        open: {
          port: bound.port,
          credential: value,
          nativeWorkspaceId,
          authority: current.paid ? ('workspace_endpoint' as const) : ('own_account' as const),
          spend: {
            capUsd,
            file: join(privateFolder(dataDir, 'roam-spend'), `${nameOf(workspaceId)}.json`),
          },
          stop: [cli, 'stop', '--wait', '10', '--dir', instance],
          claim: join(instance, 'adea-bridge'),
          // Until a bridge of this start has answered, a run that Roam holds is a left-over: nobody
          // here counts what it spends, so the first bridge stops it.
          ...(current.answered ? { takeOver: true as const } : {}),
        },
        current: () => !life.signal.aborted && scopeKey(bound.scope) === scopeKey(scope),
      }
    }
    const onClosed = (reason: string) => {
      if (reason === 'signed_out') credential = undefined
    }

    async function map(): Promise<string> {
      const known: unknown = places()[workspaceId]
      if (typeof known === 'string' && known) return known
      if (known !== undefined) throw new RoamFailure('places_unreadable')
      let workspace = made.get(workspaceId)
      let top: ReturnType<typeof createRoamBridgeProcess> | undefined
      if (!workspace) {
        top = createRoamBridgeProcess({ target: () => target(''), onClosed })
        current.bridge = top
        const folder = privateFolder(dataDir, 'roam-files', nameOf(workspaceId))
        const answer = await top.call('roam.makePlace', { name: 'Adea', folder }, life.signal)
        const id = 'ok' in answer && (answer.ok as { workspace?: unknown } | null)?.workspace
        if (typeof id !== 'string' || !id) throw new RoamFailure('start_failed')
        current.answered = true
        made.set(workspaceId, (workspace = id))
      }
      writeFileDurably(
        join(instance, 'adea-places.json'),
        `${JSON.stringify({ ...places(), [workspaceId]: workspace }, null, 2)}\n`,
        { mode: 0o600, directoryMode: 0o700 }
      )
      top?.replace()
      await top?.close()
      return workspace
    }

    let since = performance.now()
    for (let attempt = 0; !life.signal.aborted; attempt += 1) {
      try {
        place ??= await map()
        const at = place
        const bridge = (current.bridge = createRoamBridgeProcess({
          target: () => target(at),
          onClosed,
        }))
        for (const step of STARTUP_STEPS) {
          const answer = await bridge.call(step.op, step.input(at), life.signal)
          if ('error' in answer)
            throw new RoamFailure(
              answer.error.code === 'unavailable'
                ? 'start_failed'
                : step.op === PLACE_STEP && GONE.has(answer.error.code)
                  ? 'place_gone'
                  : 'prepare_failed'
            )
          current.answered = true
        }
        if (life.signal.aborted) return
        // The limit changed while this bridge was opening: it would count against the old one.
        if (capUsd !== options.capUsd(workspaceId)) {
          bridge.replace()
          continue
        }
        attempt = 0
        current.ready = true
        set('ready')
        // Open for as long as the bridge is. Its end means that the bridge, Roam or the sign-in is
        // gone, and with it the count of what is spent, so another is opened at once.
        await new Promise<void>((resolve) => {
          const stop = bridge.watch(
            'roam.watchPlace',
            { workspace: at },
            { event: () => {}, end: () => resolve() }
          )
          life.signal.addEventListener('abort', () => (stop(), resolve()), { once: true })
        })
        current.ready = false
        if (life.signal.aborted) return
        // Only the watch may have ended, as when the place is gone. The bridge must not stay behind.
        bridge.replace()
        since = performance.now()
        set('starting')
      } catch (error) {
        if (life.signal.aborted) return
        const known = error instanceof RoamFailure ? error.code : 'start_failed'
        // A step that is refused is refused again; only a Roam that did not answer is tried again,
        // which may also be one that an earlier start of Adea is still stopping.
        const again = known === 'start_failed' || known === 'sign_in_failed'
        if (!again || performance.now() - since >= (options.startMs ?? START_MS)) throw error
        current.bridge?.replace()
      }
      await pause(Math.min(RETRY_MS * 2 ** attempt, RETRY_LIMIT_MS), life.signal)
    }
  }

  /** Ends every run and then Roam, and says whether that is sure. */
  async function finish(ending: Run): Promise<boolean> {
    ending.ready = false
    ending.life.abort()
    // Before a bridge has answered there may be a Roam that is still starting, and a start that
    // waits for it. Stopping it ends both.
    const { answered } = ending
    if (!answered) await ending.halt?.()
    // The bridge stops every run and says whether it could.
    const quiet = (await ending.bridge?.close()) ?? true
    const stopped = !ending.host || (await ending.host.stop()) || (await ending.halt?.()) === true
    ending.host?.dispose()
    if (ending.paid) {
      try {
        provide(undefined)
      } catch {
        // Unreadable by now. The entry is of no use without a ticket, and the next start says so.
      }
    }
    return stopped && (quiet || !answered)
  }

  /** A terminal's programs belong to its machine, so they outlive Roam. That is meant for a quit of
   * Adea; once Roam is turned off nobody could see or stop them any more. */
  async function endTerminals({ bridge, home }: Run): Promise<void> {
    const signal = AbortSignal.timeout(TERMINALS_MS)
    const workspace = places()[home]
    if (!bridge || !workspace) return
    const answer = await bridge.call('machines.list', { workspace }, signal)
    if (!('ok' in answer)) throw new RoamFailure('terminals_unknown')
    const machines = answer.ok as readonly Readonly<{ machine: string; access: string }>[]
    await Promise.all(
      machines.map(async ({ machine, access }) => {
        if (access !== 'use') return
        const at = { workspace, machine }
        const kept = await new Promise<readonly KeptTerminal[]>((resolve) => {
          const stop = bridge.watch('terminals.watchMachine', at, {
            event: (event) => {
              resolve((event as { terminals: readonly KeptTerminal[] }).terminals)
              queueMicrotask(() => stop())
            },
            end: () => resolve([]),
          })
          signal.addEventListener('abort', () => (stop(), resolve([])), { once: true })
        })
        await Promise.all(
          kept
            .filter(({ exitCode }) => exitCode === null)
            .map((each) =>
              bridge.call('terminals.killOnMachine', { ...at, kept: each.kept }, signal)
            )
        )
      })
    )
  }

  async function end(ending: Run): Promise<void> {
    if (state === 'installing') runtime.cancel()
    const turnedOff = !closed && !options.wanted()
    const { ready } = ending
    ending.ready = false
    set('stopping')
    if (turnedOff && ready)
      await endTerminals(ending).catch(() => options.log?.('desktop shell: Pi Roam terminals kept'))
    ending.life.abort()
    await ending.done
    if (await finish(ending)) set('off')
    else set('failed', 'stop_unconfirmed')
  }

  const active = () => !closed && options.wanted()
  const own = () => (active() ? options.scope() : undefined)
  /** Adea's server is being asked whether the workspace pays. */
  let asking: Promise<unknown> | undefined
  /** The shared workspace, once the personal one was set up here: it has the keys and the model. */
  function closedNow() {
    const wanted = active() ? options.closed?.() : undefined
    // One that pays never has its groups answered on somebody else's account instead. While that is
    // not known, what already runs on this one's account goes on.
    const pays = options.paid?.pays()
    const going = run?.closed && run.scope.workspaceId === wanted?.scope.workspaceId
    if (pays === 'not_now' || ((asking || pays) && !going)) return undefined
    try {
      return wanted && places()[wanted.home] ? wanted : undefined
    } catch {
      return undefined
    }
  }
  /** What is served now: the person's own workspace, one that pays, or a shared one's groups. */
  function right() {
    const mine = own()
    if (mine) return { kind: 'own', scope: mine, home: mine.workspaceId } as const
    const paying = active() ? options.paid?.scope() : undefined
    if (paying) return { kind: 'paid', scope: paying, home: paying.workspaceId } as const
    const shared = closedNow()
    return shared && ({ kind: 'closed', ...shared } as const)
  }
  const served = () => right()?.scope
  const keyNow = () => {
    const now = right()
    return now && `${now.kind}\n${now.home}\n${scopeKey(now.scope)}`
  }

  let renewing: ReturnType<typeof setInterval> | undefined
  const quitting = new AbortController()
  async function renew(withinMs: number): Promise<void> {
    if (closed || !options.renew) return
    const waited = new AbortController()
    const asked = options.renew(withinMs).catch(() => {})
    await Promise.race([
      asked,
      pause(RENEW_WAIT_MS, AbortSignal.any([quitting.signal, waited.signal])),
    ])
    waited.abort()
  }
  /** Goes on while Roam is on, also without a run: one that ended offline comes back. */
  function keepRenewing(): void {
    const on = !closed && options.wanted() && options.renew !== undefined
    if (!on) {
      clearInterval(renewing)
      renewing = undefined
    } else if (!renewing) {
      renewing = setInterval(async () => {
        await renew(Number.POSITIVE_INFINITY)
        if (keyNow() !== run?.key) void apply()
      }, options.renewMs ?? RENEW_MS)
      renewing.unref?.()
    }
  }

  function provide(scope: Scope | undefined): void {
    try {
      options.paid?.provide(instance, scope)
    } catch {
      throw new RoamFailure('models_unreadable')
    }
  }

  async function follow(): Promise<void> {
    keepRenewing()
    // The right may only have lapsed: nothing is ended before that was asked.
    if (!served() && !closed && options.wanted()) await renew(0)
    const now = right()
    const key = keyNow()
    if (run && (run.key !== key || state === 'failed')) {
      const ending = run
      run = undefined
      await end(ending)
    }
    if (!now || !key || run) return
    const next: Run = {
      scope: { ...now.scope },
      key,
      paid: now.kind === 'paid',
      closed: now.kind === 'closed',
      home: now.home,
      life: new AbortController(),
      bridge: undefined,
      host: undefined,
      halt: undefined,
      answered: false,
      ready: false,
      done: Promise.resolve(),
    }
    run = next
    next.done = bring(next).catch(async (error: unknown) => {
      next.ready = false
      if (next.life.signal.aborted) return
      set('failed', error instanceof RoamFailure ? error.code : 'start_failed')
      // Nothing of a start that failed stays behind: a step may have left an unsafe default in
      // place, and work in Roam can start by itself.
      if (!(await finish(next))) options.log?.('desktop shell: Pi Roam stop unconfirmed')
    })
  }

  /** Makes what runs match what the person chose and the workspace they are in. */
  function apply(): Promise<void> {
    // What no longer pays loses its ticket at once, before Roam has stopped.
    const paid = options.paid?.sync(active() && !options.scope())
    // Who pays is known first, or Roam would start for a shared group and at once start again.
    const asked = paid
      ?.catch(() => {})
      .then(() => {
        if (asking === asked) asking = undefined
      })
    asking = asked
    serving = served()?.workspaceId
    work = work.then(follow, follow)
    if (paid)
      work = work
        .then(() => asked)
        .then(() => {
          serving = served()?.workspaceId
          return keyNow() === run?.key ? undefined : follow()
        })
        .catch(() => {})
    return work
  }

  /** The workspace's Roam for the window: undefined while its chats do not run here. `closed` is for
   * a caller that sends to closed sessions only, and then a shared workspace has one too. */
  function session(
    workspaceId: string,
    given?: Readonly<{ closed: boolean }>
  ): RoamSession | undefined {
    if (right()?.kind === 'closed' && !given?.closed) return undefined
    const current = run?.scope.workspaceId === workspaceId ? run : undefined
    // `off` ends a watch for good, so it is not said while an earlier start is only being stopped.
    if (!current && serving !== workspaceId) return undefined
    // The right to run here can lapse with no event: a sign-out, or an account that was not
    // checked for too long. Then nobody gets in, and what runs is ended.
    const scope = served()
    if (scope?.workspaceId !== workspaceId || (current && keyNow() !== current.key)) {
      void apply()
      return undefined
    }
    const open = () => (current && current === run && current.ready ? current.bridge : undefined)
    const call: RoamSession['call'] = async (op, input, signal) =>
      open()?.call(op, input, signal) ?? notReady
    return {
      paid: right()?.kind === 'paid',
      call: current?.paid && options.paid ? createPaidChat(options.paid, call) : call,
      watch: (op, input, handlers) => {
        const bridge = open()
        if (bridge) return bridge.watch(op, input, handlers)
        queueMicrotask(() => handlers.end(notReady.error))
        return () => {}
      },
    }
  }

  function status(): RoamHostStatus {
    // A shared workspace's own chats do not run here, which is what this tells.
    if (run?.closed) return { on: false, state: 'off' }
    const { phase, receivedBytes, totalBytes } = runtime.status()
    return {
      on: ['own', 'paid'].includes(right()?.kind ?? ''),
      ...(!closed && options.byDefault?.() ? { byDefault: true as const } : {}),
      state,
      ...(code ? { code } : {}),
      ...(state === 'installing' && totalBytes !== undefined
        ? { receivedBytes: receivedBytes ?? 0, totalBytes, ...(phase ? { phase } : {}) }
        : {}),
    }
  }
  /** Tries again after a failure. `reinstall` also replaces Roam's own files. */
  function retry(input: Readonly<{ reinstall?: boolean }> = {}): Promise<void> {
    if (input.reinstall) reinstall = true
    return apply()
  }

  return {
    session,
    apply,
    status,
    retry,
    /** What Settings asks. Answers at once: a first start can take minutes. */
    control(action: RoamHostAction): RoamHostStatus {
      if (action === 'begin') {
        // One that began is left alone: a failed start is tried again only when the person asks.
        if (!options.wanted() && options.byDefault?.()) {
          options.begin?.()
          void apply()
        }
        return status()
      }
      // The right to run here can also come with no event: the account server's word is renewed
      // for the workspace that is already open.
      if (action === 'apply' || (action === 'status' && state === 'off' && options.wanted()))
        void apply()
      else if (action !== 'status') void retry({ reinstall: action === 'reinstall' })
      return status()
    },
    /** After a change of the limit: the next bridge counts against the new one. */
    limitChanged(): void {
      if (run?.ready) run.bridge?.replace()
    },
    /** Adea quits. What this cannot wait for goes on in the bridge, which outlives this process. */
    async close(): Promise<void> {
      closed = true
      quitting.abort()
      keepRenewing()
      await apply()
    },
  }
}
