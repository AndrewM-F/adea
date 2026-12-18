// The installed-desktop acceptance lane's native half.
//
// `installed-app-acceptance.ts` owns every DECISION of the lane: the
// disposable-directory ownership rules, the isolation gate, the preflight, the
// row vocabulary and the verdict. This module owns what happens AFTER the gate
// has proved the native profile isolated: it installs the bundle, registers it
// with LaunchServices, launches the installed application and drives it.
//
// The split changes no behavior. The gate stays in `runInstalledAppAcceptance`
// and in `main`, and both reach this module only AFTER it has said the run is
// isolated. `installed-app-acceptance.ts` imports this module statically, so
// every test that loads the lane also loads, and the coverage lane counts,
// this file. The production isolation registry is unchanged and still empty,
// so no run in this repository reaches the code below with the real tools.
//
// The gate is also enforced here, not only by the callers: the entry point
// checks it before its first effect, and the two post-gate functions refuse
// the real tools unless the isolation evidence they were given passes it.
//
// Every operating-system effect goes through `NativeTools`: running a command,
// starting the application, fetching from its origin, sleeping and reading the
// clock. Nothing in this module defaults to the real tools: a caller passes
// them explicitly, and only after the gate. A test hands the module a scripted
// set, so the sequencing, the rows and the teardown are exercised without an
// installed application, a registered bundle or a launched process.
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { Effect } from 'effect'

import {
  HostOperationFailure,
  hostNative,
  hostSync,
  runHostEffect,
  runHostSync,
} from '../tooling/host-effect.ts'
import {
  acceptanceRow,
  assessNativeProfileIsolation,
  createDisposableRootEffect,
  createFinalizingStop,
  createLogFailureLedger,
  defaultArtifactPath,
  finalizeAndAssessLaunchesEffect,
  INSTALLED_APP_IDENTIFIER,
  INSTALLED_APP_ORIGIN,
  INSTALLED_APP_SCHEME,
  openAcceptanceLogEffect,
  redactRecordedText,
  removeOwnedRootEffect,
  resolveAcceptanceProfile,
  assessSocketObservation,
  runInstalledAppAcceptanceEffect,
  summarizeAcceptance,
  type AcceptanceCheck,
  type AcceptanceLog,
  type AcceptanceProfile,
  type AcceptanceRun,
  type IsolationEvidence,
  type LogFailureLedger,
  type OutputStreamProbe,
  type ProcessExitProbe,
  type RunningApp,
} from './installed-app-acceptance'
import { runInstalledAppUiRows } from './installed-app-ui-rows'
import {
  readInheritedNativeLeaseEffect,
  verifyNativeLibraryEffect,
} from './installed-app-native-descriptors'

/** LaunchServices' registration tool, used the way an installer uses it. */
export const LSREGISTER =
  '/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister'

/** What a synchronous command reported. `stdout` is null unless it was captured. */
export type SyncResult = Readonly<{ status: number | null; stdout: string | null }>

/** How a synchronous command is run. */
export type SyncOptions = Readonly<{
  /** Capture stdout as text. */
  capture?: boolean
  /** Where the command's own streams go when they are not captured. */
  stdio?: 'ignore' | 'inherit'
  maxBuffer?: number
}>

/** The output stream of a started application. */
export type ChildStream = OutputStreamProbe & {
  on(event: 'data', listener: (chunk: Buffer) => void): unknown
}

/** A started application process, as far as the lane uses it. */
export type ChildHandle = ProcessExitProbe & {
  readonly pid?: number
  readonly stdout: ChildStream | null
  readonly stderr: ChildStream | null
  kill(signal: 'SIGTERM'): unknown
}

/** The response of a fetch, as far as the lane reads it. */
export type FetchResponse = {
  readonly ok: boolean
  readonly status: number
  text(): Promise<string>
}

/** Every operating-system effect the native half has. */
export type NativeTools = Readonly<{
  runSync: (command: string, args: readonly string[], options?: SyncOptions) => SyncResult
  startChild: (
    command: string,
    options: {
      cwd: string
      env: Record<string, string | undefined>
      descriptors?: readonly number[]
    }
  ) => ChildHandle
  fetch: (
    url: string,
    init?: { headers?: Record<string, string>; signal?: AbortSignal }
  ) => Promise<FetchResponse>
  sleep: (ms: number) => Promise<void>
  now: () => number
}>

/** The real operating-system tools. */
export const realNativeTools: NativeTools = {
  runSync: (command, args, options = {}) => {
    const result = spawnSync(command, [...args], {
      ...(options.capture ? { encoding: 'utf8' as const } : {}),
      ...(options.stdio ? { stdio: options.stdio } : {}),
      ...(options.maxBuffer ? { maxBuffer: options.maxBuffer } : {}),
    })
    return {
      status: result.status ?? null,
      stdout: typeof result.stdout === 'string' ? result.stdout : null,
    }
  },
  startChild: (command, options) =>
    spawn(command, [], {
      cwd: options.cwd,
      env: options.env,
      stdio: ['ignore', 'pipe', 'pipe', ...(options.descriptors ?? [])],
      detached: false,
    }),
  fetch: (url, init) => fetch(url, init),
  sleep: (ms) => new Promise((resolve_) => setTimeout(resolve_, ms)),
  now: () => Date.now(),
}

/**
 * Refuses the real tools unless the run's isolation evidence passes the gate.
 *
 * The two functions that drive the application take their tools as an argument
 * so a test can script them. That seam must not be a way around the gate: a
 * caller that passes the real tools has to hold evidence the supported-contract
 * registry accepts, and with the registry empty nobody does. Scripted tools
 * touch nothing, so they need no evidence.
 */
export function assertRealToolsAdmitted(tools: NativeTools, evidence: IsolationEvidence): void {
  if (tools !== realNativeTools) return
  const isolation = assessNativeProfileIsolation(evidence)
  if (!isolation.isolated) {
    throw new Error(
      `the real native tools are refused: ${isolation.missing ?? 'the isolation contract is unknown'}`
    )
  }
}

/**
 * Polls until the probe reports true or the bound passes; a timeout is a failure.
 *
 * The clock and the pause are the tools', so a scripted clock drives the bound.
 */
export const waitUntilEffect = (
  probe: Effect.Effect<boolean, unknown>,
  timeoutMs: number,
  label: string,
  tools: NativeTools
): Effect.Effect<boolean, HostOperationFailure> =>
  Effect.gen(function* () {
    const deadline = (yield* hostSync(() => tools.now())) + timeoutMs
    while ((yield* hostSync(() => tools.now())) < deadline) {
      // The probe is expected to fail while the application is starting.
      if (yield* probe.pipe(Effect.orElseSucceed(() => false))) return true
      yield* hostNative(() => tools.sleep(500))
    }
    console.error(`installed-app acceptance: timed out waiting for ${label}`)
    return false
  })

/** Polls until the probe reports true or the bound passes; a timeout is a failure. */
export const waitForEffect = (
  probe: () => Promise<boolean>,
  timeoutMs: number,
  label: string,
  tools: NativeTools
): Effect.Effect<boolean, HostOperationFailure> =>
  waitUntilEffect(hostNative(probe), timeoutMs, label, tools)

/** Polls until the probe reports true or the bound passes; a timeout is a failure. */
export function waitFor(
  probe: () => Promise<boolean>,
  timeoutMs: number,
  label: string,
  tools: NativeTools
): Promise<boolean> {
  return runHostEffect(waitForEffect(probe, timeoutMs, label, tools))
}

/** The mode of a directory, as the two low bits the owner cares about. */
export const directoryModeEffect = (path: string): Effect.Effect<string | null> =>
  hostSync(() => (statSync(path).mode & 0o777).toString(8).padStart(3, '0')).pipe(
    Effect.orElseSucceed(() => null)
  )

/** The mode of a directory, as the two low bits the owner cares about. */
export function directoryMode(path: string): string | null {
  return runHostSync(directoryModeEffect(path))
}

/**
 * Copies the candidate bundle into the disposable install root.
 *
 * The copy is made with `ditto`, the tool macOS itself uses to copy an
 * application bundle: it preserves the bundle's extended attributes, so the
 * bundle's code signature still matches its contents. A plain copy breaks the
 * sealed resources, and the operating system then refuses to route a URL to
 * the copy. The bundle is never re-signed.
 *
 * The install root is inside the run's own directory, which the run created
 * and owns; nothing outside it is removed.
 */
export const installBundleEffect = (
  sourceBundle: string,
  profile: AcceptanceProfile,
  tools: NativeTools
): Effect.Effect<void, HostOperationFailure> =>
  Effect.gen(function* () {
    yield* hostSync(() => mkdirSync(profile.installRoot, { recursive: true }))
    const copied = yield* hostSync(() =>
      tools.runSync('/usr/bin/ditto', [sourceBundle, profile.installedApp], {
        stdio: 'inherit',
      })
    )
    if (copied.status !== 0 || !(yield* hostSync(() => existsSync(profile.installedApp)))) {
      return yield* Effect.fail(
        new HostOperationFailure(
          new Error(`the candidate bundle was not installed at ${profile.installedApp}`)
        )
      )
    }
  })

/** Copies the candidate bundle into the disposable install root (see `installBundleEffect`). */
export function installBundle(
  sourceBundle: string,
  profile: AcceptanceProfile,
  tools: NativeTools
): void {
  runHostSync(installBundleEffect(sourceBundle, profile, tools))
}

/**
 * The TCP peers the installed application's own processes are talking to.
 *
 * Every peer of a connected socket, as `lsof` reports it. A listening socket
 * has no peer and is not one.
 */
export const installedApplicationPeersEffect = (
  installedApp: string,
  tools: NativeTools
): Effect.Effect<string[], HostOperationFailure> =>
  Effect.gen(function* () {
    const pids = (
      (yield* hostSync(
        () => tools.runSync('/usr/bin/pgrep', ['-f', installedApp], { capture: true }).stdout
      )) ?? ''
    )
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line.length > 0)
    if (pids.length === 0) return []
    const listing = yield* hostSync(
      () =>
        tools.runSync('/usr/sbin/lsof', ['-nP', '-iTCP', '-a', '-p', ...pids], {
          capture: true,
          maxBuffer: 8 * 1024 * 1024,
        }).stdout
    )
    if (typeof listing !== 'string') return []
    const peers: string[] = []
    for (const line of listing.split('\n').slice(1)) {
      if (line.includes('(LISTEN)')) continue
      const peer = line.split(/->\s*/)[1]?.trim()
      if (peer) peers.push(peer)
    }
    // oxlint-disable-next-line unicorn/no-array-sort -- ES2022 library target
    return [...new Set(peers)].sort()
  })

/** The TCP peers the installed application's own processes are talking to. */
export function installedApplicationPeers(installedApp: string, tools: NativeTools): string[] {
  return runHostSync(installedApplicationPeersEffect(installedApp, tools))
}

/** Registers the installed copy with LaunchServices, the way an installer does. */
export const registerWithLaunchServicesEffect = (
  installedApp: string,
  tools: NativeTools
): Effect.Effect<boolean, HostOperationFailure> =>
  hostSync(() => tools.runSync(LSREGISTER, ['-f', installedApp], { capture: true }).status === 0)

/** Registers the installed copy with LaunchServices, the way an installer does. */
export function registerWithLaunchServices(installedApp: string, tools: NativeTools): boolean {
  return runHostSync(registerWithLaunchServicesEffect(installedApp, tools))
}

/** Removes the installed copy from LaunchServices. */
export const deregisterFromLaunchServicesEffect = (
  installedApp: string,
  tools: NativeTools
): Effect.Effect<void, HostOperationFailure> =>
  hostSync(() => {
    tools.runSync(LSREGISTER, ['-u', installedApp], { stdio: 'ignore' })
  })

/** Removes the installed copy from LaunchServices. */
export function deregisterFromLaunchServices(installedApp: string, tools: NativeTools): void {
  runHostSync(deregisterFromLaunchServicesEffect(installedApp, tools))
}

/** Launches the installed application with the disposable profile. */
export const launchInstalledAppEffect = (
  profile: AcceptanceProfile,
  ledger: LogFailureLedger,
  index: number,
  tools: NativeTools
): Effect.Effect<RunningApp, HostOperationFailure> =>
  Effect.gen(function* () {
    // One log file per launch: a second launch must not truncate the first
    // launch's evidence.
    const logPath = join(profile.root, `installed-app-${index}.log`)
    const launcher = join(profile.installedApp, 'Contents', 'MacOS', 'launcher')
    const binding = yield* readInheritedNativeLeaseEffect(process.env)
    if (!binding && tools === realNativeTools)
      return yield* Effect.fail(
        new HostOperationFailure(new Error('native acceptance lease is missing'))
      )
    if (binding) {
      const digest = process.env.ADEA_INSTALLED_ACCEPTANCE_LIBRARY_SHA256
      if (!digest)
        return yield* Effect.fail(
          new HostOperationFailure(new Error('native acceptance library digest is missing'))
        )
      yield* verifyNativeLibraryEffect(
        join(profile.installedApp, 'Contents', 'MacOS', 'libNativeWrapper.dylib'),
        digest
      )
    }
    const log = yield* openAcceptanceLogEffect(logPath, ledger)
    const child = yield* hostSync(() =>
      tools.startChild(launcher, {
        cwd: profile.root,
        env: {
          ...process.env,
          HOME: profile.home,
          ADEA_DATA_DIR: profile.data,
          ...binding?.environment,
        },
        ...(binding ? { descriptors: binding.descriptors } : {}),
      })
    ).pipe(
      // A launch that did not start owns no process, so its descriptor is closed here.
      Effect.tapError(() => Effect.sync(() => log.close()))
    )
    return superviseLaunch(child, log, logPath, ledger)
  })

/** Launches the installed application with the disposable profile. */
export function launchInstalledApp(
  profile: AcceptanceProfile,
  ledger: LogFailureLedger,
  index: number,
  tools: NativeTools
): RunningApp {
  return runHostSync(launchInstalledAppEffect(profile, ledger, index, tools))
}

/** A started launch: its output teed into its log, and its finalization. */
function superviseLaunch(
  child: ChildHandle,
  log: AcceptanceLog,
  logPath: string,
  ledger: LogFailureLedger
): RunningApp {
  const tee = (chunk: Buffer) => {
    log.write(chunk)
  }
  child.stdout?.on('data', tee)
  child.stderr?.on('data', tee)
  const stopper = createFinalizingStop({
    signal: () => {
      try {
        child.kill('SIGTERM')
      } catch {
        /* the process may already be gone */
      }
    },
    exit: child,
    streams: [child.stdout, child.stderr],
    close: () => log.close(),
    ledger,
  })
  return {
    pid: child.pid ?? -1,
    logPath,
    logWriteFailures: () => ledger.count(),
    teardownProblems: () => stopper.problems(),
    stop: () => stopper.stop(),
  }
}

/**
 * The installed copies of one bundle identifier that LaunchServices knows.
 *
 * The operating system routes a URL to ONE registered copy of the
 * application. When several copies are registered — a stale build output of
 * another lane, for instance — the delivery is ambiguous, and a callback
 * aimed at this lane's installation can land in another copy. The lane
 * therefore knows what else is registered, so it can say so in the artifact.
 */
export const registeredCopiesOfEffect = (
  identifier: string,
  tools: NativeTools
): Effect.Effect<string[], HostOperationFailure> =>
  hostSync(
    () =>
      tools.runSync(LSREGISTER, ['-dump'], {
        capture: true,
        maxBuffer: 128 * 1024 * 1024,
      }).stdout
  ).pipe(Effect.map((dump) => registeredCopiesIn(dump, identifier)))

/** The installed copies of one bundle identifier that LaunchServices knows. */
export function registeredCopiesOf(identifier: string, tools: NativeTools): string[] {
  return runHostSync(registeredCopiesOfEffect(identifier, tools))
}

/** The registered paths of one identifier in a LaunchServices dump. */
function registeredCopiesIn(dump: string | null, identifier: string): string[] {
  if (typeof dump !== 'string') return []
  const paths: string[] = []
  for (const block of dump.split(/^bundle id:/m).slice(1)) {
    // nosemgrep: javascript.lang.security.audit.detect-non-literal-regexp.detect-non-literal-regexp - pattern built from a repo constant or escaped value, anchored; not attacker input
    if (!new RegExp(`identifier:\\s+${identifier}\\b`).test(block)) continue
    // The dump appends the record's id in parentheses: "path: /a/b.app (0x1)".
    const match = /^path:\s+(.+?)\s+\(0x[0-9a-f]+\)$/m.exec(block)
    if (match) paths.push(match[1])
  }
  return [...new Set(paths)]
}

/**
 * Stops every process that belongs to the disposable install root.
 *
 * The scope is the disposable path, never the bundle identifier: another
 * installation of the same application on this machine is not this lane's to
 * stop.
 */
export const stopInstalledProcessesEffect = (
  installedApp: string,
  tools: NativeTools
): Effect.Effect<void, HostOperationFailure> =>
  hostSync(() => {
    tools.runSync('/usr/bin/pkill', ['-f', installedApp], { stdio: 'ignore' })
  })

/** Stops every process that belongs to the disposable install root. */
export function stopInstalledProcesses(installedApp: string, tools: NativeTools): void {
  runHostSync(stopInstalledProcessesEffect(installedApp, tools))
}

/** Fetches a path from the installed application's own origin. */
export const fetchFromInstalledAppEffect = (
  path: string,
  tools: NativeTools
): Effect.Effect<{ status: number; body: string }, HostOperationFailure> =>
  Effect.gen(function* () {
    const response = yield* hostNative(() =>
      tools.fetch(`${INSTALLED_APP_ORIGIN}${path}`, {
        headers: {
          // The same-origin headers a browser sends for the installed
          // application's own pages. The application's channel surface trusts a
          // request by its origin, so a request without it is (correctly)
          // refused with 403.
          origin: INSTALLED_APP_ORIGIN,
          referer: `${INSTALLED_APP_ORIGIN}/`,
          'sec-fetch-dest': 'document',
          'sec-fetch-site': 'same-origin',
        },
      })
    )
    return { status: response.status, body: yield* hostNative(() => response.text()) }
  })

/** Fetches a path from the installed application's own origin. */
export function fetchFromInstalledApp(
  path: string,
  tools: NativeTools
): Promise<{ status: number; body: string }> {
  return runHostEffect(fetchFromInstalledAppEffect(path, tools))
}

/** Whether the installed application's own origin answers. */
export const installedAppAnswersEffect = (
  tools: NativeTools
): Effect.Effect<boolean, HostOperationFailure> =>
  hostNative(() =>
    tools.fetch(`${INSTALLED_APP_ORIGIN}/`, {
      signal: AbortSignal.timeout(5_000),
    })
  ).pipe(Effect.map((response) => response.ok))

/** Whether the installed application's own origin answers. */
export function installedAppAnswers(tools: NativeTools): Promise<boolean> {
  return runHostEffect(installedAppAnswersEffect(tools))
}

/** What the post-gate run needs from the gate that admitted it. */
export type LaunchedRunInput = {
  bundle: string
  profile: AcceptanceProfile
  /** The evidence the gate assessed; the real tools are refused without a passing one. */
  isolationEvidence: IsolationEvidence
  /** The rows the gate and the identity check already recorded. */
  checks: AcceptanceCheck[]
  /** Records a row the way the lane's own log prints it. */
  add: (check: AcceptanceCheck) => void
  dependencies: {
    launch?: (profile: AcceptanceProfile, ledger: LogFailureLedger, index: number) => RunningApp
    fetchFromApp?: (path: string) => Promise<{ status: number; body: string }>
    openUrl?: (url: string) => void
    runUiRows?: (origin: string) => Promise<AcceptanceCheck[]>
    stopCloud?: () => Promise<boolean>
    startCloud?: () => Promise<boolean>
  }
}

/**
 * The rows that need the installed application to be running, as one program.
 *
 * Every launch it makes is finalized before the verdict; the tools are the
 * only way it reaches the operating system.
 */
export const runLaunchedAcceptanceEffect = (
  input: LaunchedRunInput,
  tools: NativeTools
): Effect.Effect<AcceptanceRun, HostOperationFailure> =>
  Effect.gen(function* () {
    yield* hostSync(() => assertRealToolsAdmitted(tools, input.isolationEvidence))
    const { profile, checks, add, dependencies } = input
    /** The competing registrations the delivery recorded, for the artifact. */
    let competingCopies: string[] = []
    // One ledger for the whole run: every launch reports its failures here, and
    // a failure anywhere in the run affects the verdict.
    const ledger = createLogFailureLedger()
    let launches = 0
    const launch = (nextProfile: AcceptanceProfile, nextLedger: LogFailureLedger, index: number) =>
      dependencies.launch
        ? hostSync(() => dependencies.launch!(nextProfile, nextLedger, index))
        : launchInstalledAppEffect(nextProfile, nextLedger, index, tools)
    const fetchFromApp = (path: string) =>
      dependencies.fetchFromApp
        ? hostNative(() => dependencies.fetchFromApp!(path))
        : fetchFromInstalledAppEffect(path, tools)
    const openUrl =
      dependencies.openUrl ??
      ((url: string) => {
        // The installed copy is named explicitly: the operating system must
        // route the callback into THIS installation, not into another
        // registration of the same scheme.
        tools.runSync('open', ['-a', profile.installedApp, url], { stdio: 'ignore' })
      })
    const answers = installedAppAnswersEffect(tools)

    // 3. The installed application starts and serves its own bundled client.
    let running = yield* launch(profile, ledger, ++launches)
    // Every launch is kept, so that EVERY one of them can be finalized — and
    // the ledger snapshotted — before the verdict is taken.
    const allLaunches: RunningApp[] = [running]
    const logPath = running.logPath
    const served = yield* waitUntilEffect(
      answers,
      60_000,
      'the installed application to serve',
      tools
    )
    add(
      acceptanceRow({
        id: 'installed-application-serves-its-own-client',
        expected:
          'the installed application answers on its own loopback origin with the client it was packaged with',
        actual: served
          ? 'the installed application answered on its own loopback origin'
          : 'the installed application never answered on its own loopback origin',
        status: served ? 'pass' : 'fail',
        evidence: 'installed-app',
      })
    )

    if (served) {
      const document = yield* fetchFromApp('/')
      add(
        acceptanceRow({
          id: 'the-served-client-is-the-installed-build',
          expected: 'the served document is the packaged client with the desktop bridge injected',
          actual: document.body.includes('/__adea/bridge.js')
            ? 'the served document carries the desktop bridge script'
            : 'the served document does not carry the desktop bridge script',
          status:
            document.status === 200 && document.body.includes('/__adea/bridge.js')
              ? 'pass'
              : 'fail',
          evidence: 'installed-app',
        })
      )

      const bridge = yield* fetchFromApp('/__adea/bridge.js')
      add(
        acceptanceRow({
          id: 'the-installed-bridge-is-served',
          expected:
            "the installed application's bridge script is served by the installed application",
          actual: `the bridge script answered ${bridge.status}`,
          status: bridge.status === 200 && bridge.body.length > 0 ? 'pass' : 'fail',
          evidence: 'installed-app',
        })
      )

      const proxied = yield* fetchFromApp('/api/workspaces')
      add(
        acceptanceRow({
          id: 'the-installed-cloud-proxy-answers',
          expected:
            "the installed application's own same-origin proxy forwards the cloud traffic it recorded at build time",
          actual: `the proxied request answered ${proxied.status}`,
          // A 401 is the cloud's own answer for an unauthenticated request; a 502
          // is the installed application's own "the cloud is unreachable".
          status: proxied.status !== 502 && proxied.status !== 500 ? 'pass' : 'fail',
          evidence: 'installed-app',
        })
      )

      // 3. The operating system's own `adea://` handoff into the installed app.
      const marker = `acceptanceMarker${yield* hostSync(() => tools.now())}`
      const callbackUrl = `${INSTALLED_APP_SCHEME}://auth/callback?code=${marker}&state=${marker}&nonce=${marker}`
      // The delivery names the installed copy explicitly, so the operating
      // system routes the URL into THIS installation rather than into another
      // registration of the same scheme. The competing registrations are only
      // RECORDED here: they are never deregistered, because a registration this
      // lane does not own belongs to another lane's build output.
      const competing = (yield* registeredCopiesOfEffect(INSTALLED_APP_IDENTIFIER, tools)).filter(
        (path) => path !== profile.installedApp && path.endsWith('.app')
      )
      yield* registerWithLaunchServicesEffect(profile.installedApp, tools)
      yield* hostSync(() => openUrl(callbackUrl))
      const callbackFile = join(profile.data, 'desktop-state', 'auth-callback.json')
      // The observable is the installed application's OWN answer to the
      // operating system's delivery: either it queues the handoff, or it
      // refuses it with a typed reason. Both prove the operating system routed
      // the URL into the installed application.
      const answered = yield* waitUntilEffect(
        hostSync(() => {
          if (existsSync(callbackFile)) return true
          const log = readFileSync(logPath, 'utf8')
          return (
            log.includes('queued the adea://auth/callback handoff') ||
            log.includes('refused an adea://auth/callback')
          )
        }),
        30_000,
        'the operating system to hand the callback to the installed application',
        tools
      )
      const log = yield* hostSync(() => readFileSync(logPath, 'utf8'))
      competingCopies = competing.map((path) => redactRecordedText(path))
      const queued = log.includes('queued the adea://auth/callback handoff')
      const refused = /refused an adea:\/\/auth\/callback \(([^)]*)\)/.exec(log)?.[1] ?? null
      add(
        acceptanceRow({
          id: 'the-operating-system-hands-the-callback-to-the-installed-app',
          expected:
            'the operating system routes an adea:// callback into the installed application, which answers it with a typed decision',
          actual: answered
            ? queued
              ? 'the installed application queued the handoff the operating system delivered'
              : `the installed application refused the delivered callback with a typed reason (${refused ?? 'unknown'})`
            : 'the installed application never answered the callback the operating system delivered',
          status: answered ? 'pass' : 'fail',
          evidence: 'installed-app',
        })
      )

      // 4a. The installed application's traffic never left the loopback
      //     interface. This is the no-provider proof for this lane: the
      //     installed application had no hosted endpoint to reach, and none of
      //     its sockets left the machine.
      // The sample is taken while the installed application is talking to its
      // cloud, so the row is evidence of the traffic it actually makes rather
      // than an empty snapshot of an idle application.
      const inFlight = hostNative(() =>
        tools.fetch(`${INSTALLED_APP_ORIGIN}/api/workspaces`, {
          signal: AbortSignal.timeout(20_000),
        })
      ).pipe(Effect.ignore)
      const sampled = hostNative(() => tools.sleep(500)).pipe(
        Effect.andThen(installedApplicationPeersEffect(profile.installedApp, tools))
      )
      const [, peers] = yield* Effect.all([inFlight, sampled], { concurrency: 'unbounded' })
      const observation = assessSocketObservation(peers)
      add(
        acceptanceRow({
          id: 'the-installed-application-traffic-stayed-on-the-loopback-interface',
          expected:
            'every TCP peer of the installed application is on the loopback interface, so no hosted provider was reached',
          actual: observation.actual,
          status: observation.status,
          evidence: 'installed-app',
        })
      )

      // 4b. The UI rows, over the installed application's own origin.
      if (dependencies.runUiRows) {
        const runUiRows = dependencies.runUiRows
        const uiRows = yield* hostNative(() => runUiRows(INSTALLED_APP_ORIGIN))
        for (const row of uiRows) add(row)
      }
    }

    // 5. The application's own state survives a relaunch.
    const stateDirectory = join(profile.data, 'dev-runtime')
    const modeBefore = yield* directoryModeEffect(stateDirectory)
    const first = running
    yield* hostNative(() => first.stop())
    yield* hostNative(() => tools.sleep(2_000))
    running = yield* launch(profile, ledger, ++launches)
    allLaunches.push(running)
    const relaunched = yield* waitUntilEffect(
      answers,
      60_000,
      'the installed application to relaunch',
      tools
    )
    add(
      acceptanceRow({
        id: 'the-installed-application-relaunches-with-its-own-state',
        expected:
          'the installed application starts again and keeps the state directory it wrote, with owner-only permissions',
        actual: relaunched
          ? `the installed application answered again; its state directory is ${modeBefore ?? 'absent'}`
          : 'the installed application did not answer after the relaunch',
        status: relaunched && modeBefore === '700' ? 'pass' : 'fail',
        evidence: 'installed-app',
      })
    )

    // 6. Recovery: the application survives a cloud it cannot reach, and
    //    recovers when the cloud comes back.
    if (dependencies.stopCloud && dependencies.startCloud) {
      const { stopCloud, startCloud } = dependencies
      yield* hostNative(() => stopCloud())
      const unreachable = yield* fetchFromApp('/api/workspaces')
      add(
        acceptanceRow({
          id: 'the-installed-application-survives-an-unreachable-cloud',
          expected:
            'the installed application keeps serving and reports the cloud as unreachable instead of failing',
          actual: `the proxied request answered ${unreachable.status} while the cloud was down`,
          status: unreachable.status === 502 ? 'pass' : 'fail',
          evidence: 'installed-app',
        })
      )
      yield* hostNative(() => startCloud())
      const recovered = yield* waitUntilEffect(
        fetchFromApp('/api/workspaces').pipe(Effect.map((answer) => answer.status !== 502)),
        60_000,
        'the installed application to reach the cloud again',
        tools
      )
      add(
        acceptanceRow({
          id: 'the-installed-application-recovers-when-the-cloud-returns',
          expected: 'the installed application reaches the cloud again without a restart',
          actual: recovered
            ? 'the installed application reached the cloud again'
            : 'the installed application never reached the cloud again',
          status: recovered ? 'pass' : 'fail',
          evidence: 'installed-app',
        })
      )
    }

    // EVERY launch is finalized — stopped, drained, and its log descriptor
    // closed — BEFORE the ledger is snapshotted and the verdict is taken. A
    // verdict taken earlier could miss the final close failure and the trailing
    // output of the last launch, and would record a pass the evidence does not
    // support.
    const finalized = yield* finalizeAndAssessLaunchesEffect(allLaunches, ledger)
    const logWriteFailures = finalized.failures
    const completeness = finalized.completeness
    const teardownProblems = allLaunches.flatMap((app) => app.teardownProblems?.() ?? [])
    add(
      acceptanceRow({
        id: 'the-run-log-recorded-everything',
        expected:
          "every launch of the installed application wrote its output to the run's own log, with no failed write",
        actual: completeness.actual,
        status: completeness.status,
        evidence: 'installed-app',
      })
    )
    yield* stopInstalledProcessesEffect(profile.installedApp, tools)
    const summary = summarizeAcceptance(checks)
    return {
      checks,
      artifact: {
        summary,
        origin: INSTALLED_APP_ORIGIN,
        // The published artifact may not carry a machine path.
        bundle: redactRecordedText(input.bundle),
        // This disposable root is useful as an artifact field, but its host path
        // is not: macOS temp roots live outside the redactor's /tmp patterns.
        profileRoot: '<disposable profile root>',
        competingCopies,
        logWriteFailures,
        teardownProblems,
        checks,
      },
    }
  })

/**
 * Runs the rows that need the installed application to be running.
 *
 * It is entered only after the isolation gate has proved the native profile
 * isolated. The tools are a required argument with no default, and the real
 * ones are refused before the first effect unless the evidence passes the gate
 * again.
 */
export function runLaunchedAcceptance(
  input: LaunchedRunInput,
  tools: NativeTools
): Promise<AcceptanceRun> {
  return runHostEffect(runLaunchedAcceptanceEffect(input, tools))
}

/** What the entry point hands over once it has read its arguments. */
export type NativeEntryInput = {
  /** The candidate bundle, already resolved. */
  bundle: string
  profileParent: string
  artifactPath: string | undefined
  evidence: IsolationEvidence
  stopCloudCommand: string | undefined
  startCloudCommand: string | undefined
}

/** What the entry point reports: an exit code, and why it refused when it did. */
export type NativeEntryResult = { exitCode: number; refused?: string }

/**
 * The lane's native entry point.
 *
 * The supported-isolation gate is the FIRST thing it does. Without a passing
 * assessment it returns before it creates a directory, copies a bundle or
 * registers anything, and says why. The caller owns the process exit.
 */
export const runNativeAcceptanceEntryEffect = (
  input: NativeEntryInput,
  tools: NativeTools
): Effect.Effect<NativeEntryResult, HostOperationFailure> =>
  Effect.suspend(() => {
    const isolation = assessNativeProfileIsolation(input.evidence)
    if (!isolation.isolated) {
      return Effect.succeed<NativeEntryResult>({
        exitCode: 1,
        refused: isolation.missing ?? 'the isolation contract is unknown',
      })
    }
    return runAdmittedNativeEntryEffect(input, tools)
  })

/** The lane's native entry point (see `runNativeAcceptanceEntryEffect`). */
export function runNativeAcceptanceEntry(
  input: NativeEntryInput,
  tools: NativeTools
): Promise<NativeEntryResult> {
  return runHostEffect(runNativeAcceptanceEntryEffect(input, tools))
}

/**
 * The entry point's work once the gate has admitted the run: the disposable
 * directory, the install, the registration and the run.
 *
 * It does not decide admission, so the real tools are refused here unless the
 * evidence passes the gate; scripted tools are not. The run it starts goes
 * through `runInstalledAppAcceptance`, which makes the same isolation decision
 * again from the same evidence. It returns the exit code instead of exiting.
 */
export const runAdmittedNativeEntryEffect = (
  input: NativeEntryInput,
  tools: NativeTools
): Effect.Effect<{ exitCode: number }, HostOperationFailure> =>
  Effect.gen(function* () {
    yield* hostSync(() => assertRealToolsAdmitted(tools, input.evidence))
    // The run creates its OWN unique directory inside the caller-named parent.
    // The parent is never removed, and the run never writes into it outside the
    // directory it created.
    const root = yield* createDisposableRootEffect({ parent: input.profileParent })
    const profile = resolveAcceptanceProfile(root.path)
    yield* hostSync(() => {
      mkdirSync(profile.home, { recursive: true })
      mkdirSync(profile.data, { recursive: true })
    })

    // The artifact lives OUTSIDE the directory the teardown removes, so the
    // evidence of a run always outlives the run.
    const destination = input.artifactPath ?? defaultArtifactPath(root)
    yield* hostSync(() => mkdirSync(dirname(destination), { recursive: true }))

    const supportParent = input.evidence.realRoot
    const supportPath = input.evidence.profilePath

    yield* installBundleEffect(resolve(input.bundle), profile, tools)
    const registered = yield* registerWithLaunchServicesEffect(profile.installedApp, tools)
    console.log(
      `installed-app acceptance: installed ${profile.installedApp}; LaunchServices registration ${registered ? 'succeeded' : 'failed'}`
    )

    const run = yield* runInstalledAppAcceptanceEffect({
      bundle: resolve(input.bundle),
      profile,
      isolationEvidence: input.evidence,
      // The optional-view rows (#536) follow the navigation rows on the same origin. They are
      // loaded only for a launched run, so a run that never launches does not load Playwright
      // twice; the acceptance lane still lists each of them as pending.
      runUiRows: async (origin) => [
        ...(await runInstalledAppUiRows(origin, dirname(destination))),
        ...(await (
          await import('./installed-app-optional-view-rows')
        ).runInstalledAppOptionalViewRows(origin, dirname(destination))),
      ],
      ...(input.stopCloudCommand
        ? {
            stopCloud: async () => {
              tools.runSync('/bin/sh', ['-c', input.stopCloudCommand ?? ''], { stdio: 'ignore' })
              return true
            },
          }
        : {}),
      ...(input.startCloudCommand
        ? {
            startCloud: async () => {
              tools.runSync('/bin/sh', ['-c', input.startCloudCommand ?? ''], { stdio: 'ignore' })
              return true
            },
          }
        : {}),
    }).pipe(
      // However the run ends, the installed copy's processes are stopped and its registration
      // is removed.
      Effect.ensuring(
        Effect.sync(() => {
          tools.runSync('/usr/bin/pkill', ['-f', profile.installedApp], { stdio: 'ignore' })
          tools.runSync(LSREGISTER, ['-u', profile.installedApp], { stdio: 'ignore' })
        })
      )
    )

    // Nothing under the real user's Application Support directory is written,
    // marked or removed by this lane — not before the run, not after it, and
    // not on the basis of what the directory looked like at any point. The only
    // directory the lane removes is the unique one it created and owns.
    run.artifact.launchServices = {
      identifier: INSTALLED_APP_IDENTIFIER,
      installedCopy: redactRecordedText(profile.installedApp),
      competingCopies: (run.artifact.competingCopies as string[] | undefined) ?? [],
    }
    delete run.artifact.competingCopies
    run.artifact.applicationSupport = {
      root: redactRecordedText(supportParent),
      nativeProfilePath: redactRecordedText(supportPath),
      touchedByThisRun: false,
      decision:
        'the lane writes, marks and removes nothing under the real user Application Support directory; the only directory it removes is the unique one it created and owns',
    }

    yield* hostSync(() => writeFileSync(destination, `${JSON.stringify(run.artifact, null, 2)}\n`))
    console.log(
      `installed-app acceptance: ${JSON.stringify(run.artifact.summary)} -> ${destination}`
    )

    // The teardown removes exactly the directory this run created, and only
    // when its ownership marker still matches.
    const removal = yield* removeOwnedRootEffect(root)
    console.log(`installed-app acceptance: ${removal.reason}`)
    return { exitCode: run.checks.every((check) => check.status === 'pass') ? 0 : 1 }
  })

/**
 * The entry point's work once the gate has admitted the run (see
 * `runAdmittedNativeEntryEffect`). It returns the exit code instead of exiting.
 */
export function runAdmittedNativeEntry(
  input: NativeEntryInput,
  tools: NativeTools
): Promise<{ exitCode: number }> {
  return runHostEffect(runAdmittedNativeEntryEffect(input, tools))
}
