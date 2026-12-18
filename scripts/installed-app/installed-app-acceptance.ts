// The installed-desktop acceptance lane.
//
// What this lane is: a HOST-SIDE driver for the INSTALLED macOS application.
// It installs the candidate bundle into a disposable install root, registers
// it with LaunchServices the way an installer does, launches the installed
// application with a disposable profile, and then exercises the application
// through the surfaces the installed application itself owns:
//
//   - the application's own loopback server, serving the client build that
//     was packaged INTO the installed bundle;
//   - the application's own bridge and gateway surface (`/__adea/*`);
//   - the application's own same-origin cloud proxy (`/api/*`);
//   - the operating system's own `adea://` URL handoff into the installed
//     application;
//   - the application's own process lifecycle (start, restart after an
//     interrupted run, relaunch with its state intact).
//
// What this lane is NOT: a source-level test, and not a browser-only test.
// Every row below is answered by the installed process, over the installed
// bundle's own server, or by the operating system's own URL routing. The one
// surface this lane cannot drive is the application's own WINDOW WIDGET: the
// macOS bundle renders through the native (WKWebView) renderer, which exposes
// no programmatic channel, and driving a native window needs an accessibility
// grant this environment does not have. The UI rows therefore run against the
// installed application's own origin, through the installed application's own
// bridge and gateway, and each row records which of the two it is.
//
// SAFETY RULES THIS LANE KEEPS, and how each one is enforced:
//   - it never deletes a path it did not create. The run's directory is a
//     UNIQUELY created child of a caller-named PARENT, and it carries an
//     ownership marker; the teardown removes it only when that marker still
//     matches this run. A caller-named path is never a removal target, and
//     two runs never share a directory;
//   - the artifact is written OUTSIDE the directory the teardown removes, so
//     the evidence of a run always outlives the run;
//   - it never deletes unrelated application-support data. Exactly ONE path is
//     even a candidate for removal: the renderer's own profile directory for
//     this application's identity AND channel, and only when that exact path
//     did not exist before the run. Nothing is inferred from a before/after
//     listing, and no other entry is ever touched;
//   - it never installs into the user's /Applications: the installed copy
//     lives in the disposable install root and is registered with
//     LaunchServices explicitly, and deregistered at teardown;
//   - it never reaches a credential store. The application's own credential
//     calls are observed, never issued by this lane;
//   - it never reaches a hosted service: the cloud origin is the one the
//     candidate bundle records.
//
// Usage:
//   bun scripts/installed-app/installed-app-acceptance.ts --app-bundle <path to Adea-dev.app> \
//     [--artifact <path>] [--profile-parent <dir>]
//
// `--profile-parent` names the PARENT directory the run creates its unique
// directory in. The parent is never removed, and the run never writes into it
// outside the unique directory it creates.
import {
  closeSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  rmSync,
  writeFileSync,
  writeSync,
} from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { randomUUID } from 'node:crypto'
import { Effect } from 'effect'

import {
  hostNative,
  hostSync,
  runHostEffect,
  runHostMain,
  runHostSync,
  type HostOperationFailure,
} from '../tooling/host-effect.ts'
import {
  realNativeTools,
  runLaunchedAcceptanceEffect,
  runNativeAcceptanceEntryEffect,
} from './installed-app-native-run'
import { INSTALLED_APP_OPTIONAL_VIEW_ROW_IDS } from './installed-app-optional-view-verdicts'
import { INSTALLED_APP_UI_ROW_IDS } from './installed-app-ui-rows'

/** The loopback origin the packaged desktop shell serves its client on. */
export const INSTALLED_APP_ORIGIN = 'http://127.0.0.1:4789'
/** The desktop application's own bundle identifier (the installed identity). */
export const INSTALLED_APP_IDENTIFIER = 'dev.adea.desktop'
/** The URL scheme the desktop application registers with the operating system. */
export const INSTALLED_APP_SCHEME = 'adea'
/** The ownership marker file every directory this lane creates carries. */
export const ACCEPTANCE_OWNER_MARKER = '.adea-acceptance-owner'
/**
 * The outcome of one matrix row.
 *
 * `pending` is NOT a pass: it means the row could not be verified with the
 * authority this run has, and it keeps the run's verdict red. A hidden
 * unfinished flow is exactly what this lane exists to prevent.
 */
export type AcceptanceStatus = 'pass' | 'fail' | 'pending'

/** One row of the acceptance matrix. */
export type AcceptanceCheck = Readonly<{
  id: string
  /** What the installed application was asked to do. */
  expected: string
  /** What was observed. */
  actual: string
  /** Whether the row held. */
  ok: boolean
  /** The row's outcome; `pending` is never a pass. */
  status: AcceptanceStatus
  /**
   * How the answer was obtained. `installed-app` means the installed process
   * or the operating system answered; `installed-app-origin` means the
   * installed application's own origin answered (its server, bridge and
   * gateway), with the native window widget itself not involved.
   */
  evidence: 'installed-app' | 'installed-app-origin' | 'host'
}>

/** Builds a row, deriving `ok` from the status. */
export function acceptanceRow(
  row: Omit<AcceptanceCheck, 'ok'> & { ok?: boolean }
): AcceptanceCheck {
  const status = row.status ?? (row.ok === false ? 'fail' : 'pass')
  return { ...row, status, ok: status === 'pass' }
}

/** The disposable profile layout one acceptance run uses. */
export type AcceptanceProfile = Readonly<{
  /** The unique directory this run owns. Everything under it is removed at teardown. */
  root: string
  /** The disposable HOME the installed application is launched with. */
  home: string
  /** The disposable application data directory. */
  data: string
  /** The disposable install root the bundle is copied into. */
  installRoot: string
  /** The installed application bundle, inside the disposable install root. */
  installedApp: string
}>

/** Resolves the disposable profile layout for one run's own directory. */
export function resolveAcceptanceProfile(
  root: string,
  appName = 'Adea-dev.app'
): AcceptanceProfile {
  const base = resolve(root)
  return {
    root: base,
    home: join(base, 'home'),
    data: join(base, 'data'),
    installRoot: join(base, 'Applications'),
    installedApp: join(base, 'Applications', appName),
  }
}

/**
 * A directory this run created, and the token that proves it owns it.
 *
 * The directory is created UNIQUE (the operating system guarantees the name
 * is not in use), so two runs never share it and a caller-named path is never
 * a removal target. The token is written into the directory as an ownership
 * marker; the teardown refuses to remove a directory whose marker does not
 * match.
 */
export type DisposableRoot = Readonly<{
  /** The unique directory this run created. */
  path: string
  /** The token that proves this run owns the directory. */
  token: string
  /** The marker file inside the directory. */
  markerPath: string
  /** The parent the unique directory was created in. */
  parent: string
}>

/**
 * Creates the unique directory one run owns.
 *
 * The caller names a PARENT. The parent is only used as the place the unique
 * child is created in; it is never created, never written into and never
 * removed. The unique child carries the ownership marker.
 */
export const createDisposableRootEffect = (
  options: {
    parent?: string
    prefix?: string
    token?: string
  } = {}
): Effect.Effect<DisposableRoot, HostOperationFailure> =>
  Effect.gen(function* () {
    const parent = resolve(options.parent ?? tmpdir())
    yield* hostSync(() => mkdirSync(parent, { recursive: true }))
    const path = yield* hostSync(() =>
      mkdtempSync(join(parent, options.prefix ?? 'adea-acceptance-'))
    )
    const token = options.token ?? randomUUID()
    const markerPath = join(path, ACCEPTANCE_OWNER_MARKER)
    yield* hostSync(() => writeFileSync(markerPath, `${token}\n`, { mode: 0o600 }))
    return { path, token, markerPath, parent }
  })

/** Creates the unique directory one run owns (see `createDisposableRootEffect`). */
export function createDisposableRoot(
  options: {
    parent?: string
    prefix?: string
    token?: string
  } = {}
): DisposableRoot {
  return runHostSync(createDisposableRootEffect(options))
}

/** The outcome of a teardown attempt. */
export type RootRemoval = Readonly<{ removed: boolean; reason: string }>

/**
 * Removes a directory this run created, and nothing else.
 *
 * The directory is removed only when its ownership marker still carries this
 * run's token. A directory without a marker, with a different marker, or one
 * that is not inside the parent it was created in, is left exactly as it is.
 */
export const removeOwnedRootEffect = (root: DisposableRoot): Effect.Effect<RootRemoval> =>
  Effect.gen(function* () {
    const marker = yield* hostSync(() => readFileSync(root.markerPath, 'utf8').trim()).pipe(
      Effect.orElseSucceed(() => null)
    )
    if (marker === null) {
      return { removed: false, reason: 'the directory carries no ownership marker' }
    }
    if (marker !== root.token) {
      return { removed: false, reason: 'the directory carries another run’s ownership marker' }
    }
    if (resolve(root.path) === resolve(root.parent)) {
      return { removed: false, reason: 'the directory is the parent itself' }
    }
    if (!resolve(root.path).startsWith(resolve(root.parent) + '/')) {
      return { removed: false, reason: 'the directory is outside the parent it was created in' }
    }
    const removed = yield* hostSync(() => rmSync(root.path, { force: true, recursive: true })).pipe(
      Effect.as(true),
      Effect.orElseSucceed(() => false)
    )
    if (!removed) return { removed: false, reason: 'the directory could not be removed' }
    return { removed: true, reason: 'the directory this run created was removed' }
  })

/** Removes a directory this run created, and nothing else (see `removeOwnedRootEffect`). */
export function removeOwnedRoot(root: DisposableRoot): RootRemoval {
  return runHostSync(removeOwnedRootEffect(root))
}

/**
 * The renderer's own profile directory for this application's identity and
 * channel — the ONE path outside the disposable directory that the installed
 * application writes to.
 */
export function resolveOwnedApplicationSupportPath(options: {
  identifier?: string
  channel?: string
  home?: string
}): string {
  const identifier = options.identifier ?? INSTALLED_APP_IDENTIFIER
  const channel = options.channel ?? 'dev'
  return join(options.home ?? homedir(), 'Library', 'Application Support', identifier, channel)
}

/** The outcome of the application-support cleanup decision. */
export type ApplicationSupportCleanup = Readonly<{ remove: boolean; reason: string }>

/**
 * Decides whether ONE application-support path may be removed.
 *
 * The decision never infers ownership from a before/after listing. A path is
 * removable only when it is the exact expected path for this application's
 * identity and channel, and that exact path did not exist before the run. A
 * path that existed before belongs to the operator and is never touched.
 */
export function planApplicationSupportCleanup(input: {
  path: string
  existedBefore: boolean
  expectedParent: string
}): ApplicationSupportCleanup {
  if (input.existedBefore) {
    return { remove: false, reason: 'the path existed before this run and is not this run’s' }
  }
  if (!resolve(input.path).startsWith(resolve(input.expectedParent) + '/')) {
    return { remove: false, reason: 'the path is outside the application identity directory' }
  }
  return {
    remove: true,
    reason: 'the exact path this run’s installation writes did not exist before the run',
  }
}

/**
 * The verdict of one run: every row, and the counts.
 *
 * A run is a pass only when every row is `pass`. A row that failed and a row
 * that could not be verified are both counted as not-passed: a hidden
 * unfinished flow is exactly what this lane exists to prevent.
 */
export function summarizeAcceptance(checks: readonly AcceptanceCheck[]): {
  passed: number
  failed: number
  pending: number
  total: number
  ok: boolean
} {
  const passed = checks.filter((check) => check.status === 'pass').length
  const pending = checks.filter((check) => check.status === 'pending').length
  const failed = checks.filter((check) => check.status === 'fail').length
  const total = checks.length
  return { passed, failed, pending, total, ok: total > 0 && passed === total }
}

/**
 * Removes anything that could carry a secret or a machine path from a
 * recorded string. The artifact is published, so it may not carry a token, a
 * credential, an account or the operator's home directory.
 */
export function redactRecordedText(text: string, home = homedir()): string {
  let output = text
  if (home) output = output.split(home).join('~')
  output = output.replace(/adea_tmp_[A-Za-z0-9_-]+/g, 'adea_tmp_<redacted>')
  output = output.replace(
    /\b(?:token|secret|password|code|verifier|challenge|credential)[=:]\s*"?[A-Za-z0-9._~+/=-]{8,}"?/gi,
    '$1=<redacted>'
  )
  output = output.replace(/\/(?:private\/)?tmp\/[^\s"']+/g, '/tmp/<redacted>')
  return output
}

/**
 * The run's log file, with an EXPLICIT file-descriptor lifecycle.
 *
 * The descriptor is opened when the application starts and closed when the
 * application stops. A write that fails is COUNTED and reported in the
 * artifact; it is never swallowed, because a silent log is a silent gap in
 * the evidence.
 */
export type AcceptanceLog = Readonly<{
  path: string
  /** The number of writes that failed. */
  failures: () => number
  /** Writes a chunk; returns false when the write failed. */
  write: (chunk: Buffer) => boolean
  /** Closes the descriptor. Safe to call more than once. */
  close: () => void
}>

/**
 * Opens the run's log file with an explicit descriptor lifecycle.
 *
 * The descriptor outlives this program: it belongs to one launch and is closed by that
 * launch's finalization, so the returned log carries its own `close`.
 */
export const openAcceptanceLogEffect = (
  path: string,
  ledger?: LogFailureLedger
): Effect.Effect<AcceptanceLog, HostOperationFailure> =>
  hostSync(() => openSync(path, 'w')).pipe(
    Effect.map((descriptor) => acceptanceLog(path, descriptor, ledger))
  )

/** Opens the run's log file with an explicit descriptor lifecycle. */
export function openAcceptanceLog(path: string, ledger?: LogFailureLedger): AcceptanceLog {
  return runHostSync(openAcceptanceLogEffect(path, ledger))
}

/** The log over a descriptor that is already open. */
function acceptanceLog(path: string, descriptor: number, ledger?: LogFailureLedger): AcceptanceLog {
  let failures = 0
  let closed = false
  const record = () => {
    failures += 1
    ledger?.record()
  }
  return {
    path,
    failures: () => failures,
    write(chunk: Buffer) {
      if (closed) {
        // A write that arrives after the descriptor closed is still a failure
        // of this run's evidence, and it is counted.
        record()
        return false
      }
      try {
        writeSync(descriptor, chunk)
        return true
      } catch {
        record()
        return false
      }
    },
    close() {
      if (closed) return
      closed = true
      try {
        closeSync(descriptor)
      } catch {
        record()
      }
    },
  }
}

/**
 * The ledger of log-write failures across a whole run.
 *
 * A run launches the application more than once and each launch owns its own
 * descriptor. A failure in ANY launch — including a write that arrives after
 * that launch's descriptor was closed — belongs to the run's evidence, so the
 * failures are counted in one ledger that outlives every launch. A failure
 * that is merely recorded and then discarded is a silent gap in the evidence.
 */
export type LogFailureLedger = Readonly<{
  /** The number of failed writes across every launch of the run. */
  count: () => number
  /** Records one failed write. */
  record: () => void
}>

/**
 * The verdict of the run's own logging.
 *
 * A run whose evidence could not be written is not a pass: the failure count
 * decides the row, and a failure in ANY launch — including a write that
 * arrived after that launch's descriptor was closed — counts.
 */
export function assessLogCompleteness(
  failures: number,
  launches: number
): {
  status: AcceptanceStatus
  actual: string
} {
  if (failures > 0) {
    return {
      status: 'fail',
      actual: `${failures} log write failure(s) across ${launches} launch(es)`,
    }
  }
  return {
    status: 'pass',
    actual: `${launches} launch(es) were logged with no write failure`,
  }
}

/** Creates the run's log-failure ledger. */
export function createLogFailureLedger(): LogFailureLedger {
  let failures = 0
  return {
    count: () => failures,
    record: () => {
      failures += 1
    },
  }
}

/**
 * What the lane knows about where the native renderer will write.
 *
 * `isolated` is true only when the native profile root is OUTSIDE the real
 * user's Application Support directory. Anything else is a write into the
 * operator's own profile, and the lane must not perform it.
 */
export type NativeProfileIsolation = Readonly<{
  /** Whether the run's native profile root is isolated from the real user's profile. */
  isolated: boolean
  /** The exact contract that would be needed to isolate it, when it is not. */
  missing: string | null
  /** Where the native profile would be written. */
  profilePath: string
}>

/**
 * The evidence a run offers about its native profile isolation.
 *
 * The evidence is a CONTRACT the repository recognises, plus the environment
 * the run would use. A label, a channel name or a path somebody computed is
 * not evidence: none of them is checked against anything the native side
 * honours.
 */
export type IsolationEvidence = Readonly<{
  /** The native profile root the run would use. */
  profilePath: string
  /** The real user's Application Support root for this application's identity. */
  realRoot: string
  /** The contract the caller claims is in force, when it claims one. */
  claimed?: Readonly<{
    /** The contract's identifier. */
    id: string
    /** The environment the run would use. */
    environment: Readonly<Record<string, string | undefined>>
  }>
}>

/**
 * A supported contract that can establish that a run's native profile root
 * is outside the real user's Application Support directory.
 */
export type SupportedIsolationContract = Readonly<{
  /** The contract's identifier, as the supported contract names it. */
  id: string
  /**
   * Whether the contract is in force for this run, and the profile root it
   * establishes. A contract that is not in force establishes nothing.
   */
  inForce: (evidence: IsolationEvidence) => {
    inForce: boolean
    profilePath: string | null
  }
}>

/**
 * The supported native profile isolation contracts.
 *
 * The registry is **EMPTY on purpose**. The Electrobun native core resolves
 * the CEF profile root from the real user's home — the disposable `HOME` the
 * lane sets does not move it — and the devkit exposes no per-run
 * Application Support root (only `ELECTROBUN_INSTALL_ROOT_NAME`,
 * `ELECTROBUN_LAUNCHER_PID` and the Linux `XDG_*` variables). There is
 * therefore no contract this lane could validate, and the assessor fails
 * closed.
 *
 * When a supported per-run native profile contract lands, it is registered
 * here with the check that proves it is in force, and the assessor starts
 * honouring it — and only then.
 */
export const SUPPORTED_ISOLATION_CONTRACTS: readonly SupportedIsolationContract[] = []

/**
 * Decides whether the lane may launch the installed application at all.
 *
 * The lane launches only when a SUPPORTED contract is in force and the profile
 * root it establishes is outside the real user's Application Support
 * directory. Everything else fails closed:
 *
 *   - a claim that names a contract the repository does not support is
 *     refused — a descriptive label is not evidence;
 *   - a profile path outside the real root is not evidence by itself,
 *     because nothing proves the native side would use it.
 *
 * The exact missing contract is reported so the record says what would be
 * needed, instead of asserting an isolation nobody proved.
 */
export function assessNativeProfileIsolation(evidence: IsolationEvidence): NativeProfileIsolation {
  const profilePath = resolve(evidence.profilePath)
  const claimed = evidence.claimed
  const contract = claimed
    ? SUPPORTED_ISOLATION_CONTRACTS.find((entry) => entry.id === claimed.id)
    : undefined
  if (!contract) {
    return {
      isolated: false,
      missing: claimed
        ? `the claimed isolation contract "${claimed.id}" is not a supported native profile isolation contract; a label, a bundle channel or a computed path is not evidence`
        : "no supported native profile isolation contract is in force; the native renderer resolves its profile root from the real user home and the devkit exposes no per-run root, so launching writes into the operator's own Application Support directory",
      profilePath,
    }
  }
  const state = contract.inForce(evidence)
  if (!state.inForce || !state.profilePath) {
    return {
      isolated: false,
      missing: `the supported isolation contract "${contract.id}" is not in force for this run`,
      profilePath,
    }
  }
  const established = resolve(state.profilePath)
  const realRoot = resolve(evidence.realRoot)
  if (established === realRoot || established.startsWith(realRoot + '/')) {
    return {
      isolated: false,
      missing: `the supported isolation contract "${contract.id}" resolved a profile root inside the real user's Application Support directory`,
      profilePath: established,
    }
  }
  return { isolated: true, missing: null, profilePath: established }
}

/**
 * The evidence a run would offer about its native profile.
 *
 * It is read from the bundle's own identity, and reading it touches nothing:
 * the bundle is read, never copied, and the real user's profile is never
 * opened.
 */
export const isolationEvidenceForBundleEffect = (
  bundle: string,
  home = homedir()
): Effect.Effect<IsolationEvidence> =>
  Effect.gen(function* () {
    const identifier = (yield* readBundleIdentifier(bundle)) ?? INSTALLED_APP_IDENTIFIER
    const channel = yield* readBundleChannel(bundle)
    const realRoot = join(home, 'Library', 'Application Support', identifier)
    return {
      profilePath: resolveOwnedApplicationSupportPath({ identifier, channel, home }),
      realRoot,
    }
  })

/** The evidence a run would offer about its native profile (see `isolationEvidenceForBundleEffect`). */
export function isolationEvidenceForBundle(bundle: string, home = homedir()): IsolationEvidence {
  return runHostSync(isolationEvidenceForBundleEffect(bundle, home))
}

/**
 * The side effects a run performs, recorded for the evidence.
 *
 * The preflight records nothing: it exists so that a test can prove the
 * preflight performs none.
 */
export type RunSideEffects = Readonly<{
  /** Records one side effect. */
  record: (event: 'install' | 'register' | 'launch' | 'profile-touch') => void
}>

/**
 * The truthful result of a run that cannot launch.
 *
 * It is produced WITHOUT copying the bundle, WITHOUT registering it with
 * LaunchServices, WITHOUT launching anything and WITHOUT touching the real
 * user's profile: the decision to refuse comes first, and the evidence says
 * exactly which rows are unproved and why.
 */
export type PreflightRun = {
  checks: AcceptanceCheck[]
  artifact: Record<string, unknown>
}

/**
 * The side-effect-free preflight.
 *
 * It answers one question — may this run launch? — and records the truthful
 * pending evidence when the answer is no. It performs no install, no
 * registration, no launch and no profile access.
 */
export const runInstalledAppPreflightEffect = (dependencies: {
  bundle: string
  evidence: IsolationEvidence
  /** Records side effects; the preflight records none. */
  sideEffects?: RunSideEffects
}): Effect.Effect<PreflightRun> =>
  Effect.gen(function* () {
    const target = yield* readBuildTarget(dependencies.bundle)
    const scheme = yield* bundleDeclaresScheme(dependencies.bundle)
    return preflightRun(dependencies, target, scheme)
  })

/** The side-effect-free preflight (see `runInstalledAppPreflightEffect`). */
export function runInstalledAppPreflight(dependencies: {
  bundle: string
  evidence: IsolationEvidence
  /** Records side effects; the preflight records none. */
  sideEffects?: RunSideEffects
}): Promise<PreflightRun> {
  return runHostEffect(runInstalledAppPreflightEffect(dependencies))
}

/** The preflight's rows and artifact, from what it read of the bundle. */
function preflightRun(
  dependencies: { bundle: string; evidence: IsolationEvidence },
  target: BuildTarget | null,
  scheme: boolean
): PreflightRun {
  const isolation = assessNativeProfileIsolation(dependencies.evidence)
  const checks: AcceptanceCheck[] = []
  const add = (check: AcceptanceCheck) => {
    checks.push(check)
  }
  add(
    acceptanceRow({
      id: 'installed-bundle-identity',
      expected: `the installed bundle declares the ${INSTALLED_APP_SCHEME} URL scheme and carries its build target record`,
      actual: scheme
        ? `the scheme is declared; ${describeBuildTarget(target)}`
        : 'the bundle does not declare the URL scheme',
      status: scheme && target?.kind === 'valid' ? 'pass' : 'fail',
      evidence: 'host',
    })
  )
  for (const row of launchDependentRows(isolation.missing ?? 'the isolation contract is unknown')) {
    add(row)
  }
  const summary = summarizeAcceptance(checks)
  return {
    checks,
    artifact: {
      summary,
      origin: INSTALLED_APP_ORIGIN,
      bundle: redactRecordedText(dependencies.bundle),
      isolation: {
        isolated: isolation.isolated,
        missing: isolation.missing,
        profilePath: redactRecordedText(isolation.profilePath),
      },
      installed: false,
      registered: false,
      launched: false,
      sideEffects: [],
      checks,
    },
  }
}

/**
 * The verdict of a socket observation.
 *
 * An empty observation is NOT a pass: no peer was seen, so the traffic was
 * not observed at all, and the row stays unproved.
 */
export function assessSocketObservation(peers: readonly string[]): {
  status: AcceptanceStatus
  actual: string
} {
  if (peers.length === 0) {
    return {
      status: 'pending',
      actual:
        'the socket discovery returned no peer, so the traffic was not observed and the row stays unproved',
    }
  }
  const offLoopback = peers.filter(
    (peer) => !peer.startsWith('127.') && !peer.startsWith('[::1]') && !peer.startsWith('::1')
  )
  if (offLoopback.length > 0) {
    return {
      status: 'fail',
      actual: `${offLoopback.length} of ${peers.length} peer(s) were off the loopback interface`,
    }
  }
  return {
    status: 'pass',
    actual: `the installed application talked to ${peers.length} peer(s), all on the loopback interface`,
  }
}

/** The rows that need the installed application to be running. */
export const LAUNCH_DEPENDENT_ROW_IDS = [
  'installed-application-serves-its-own-client',
  'the-served-client-is-the-installed-build',
  'the-installed-bridge-is-served',
  'the-installed-cloud-proxy-answers',
  'the-operating-system-hands-the-callback-to-the-installed-app',
  'the-installed-application-traffic-stayed-on-the-loopback-interface',
  'the-installed-application-relaunches-with-its-own-state',
  'the-run-log-recorded-everything',
  'the-installed-application-survives-an-unreachable-cloud',
  'the-installed-application-recovers-when-the-cloud-returns',
] as const

function argValue(name: string, argv: readonly string[] = process.argv): string | undefined {
  const index = argv.indexOf(name)
  return index >= 0 ? argv[index + 1] : undefined
}

/** The modes the desktop build records; anything else in the bundle is not echoed. */
const BUILD_TARGET_MODES = ['release', 'local', 'hosted-dev'] as const
/** The record is a tiny JSON file; a larger one is not read as a target at all. */
const BUILD_TARGET_MAX_TEXT = 2048
/** An origin longer than this is not a plausible one and is rejected, not truncated. */
const BUILD_TARGET_MAX_ORIGIN = 200

/**
 * What the installed bundle's build target record yields for the artifact:
 * a `valid` target whose origin is the origin ONLY, a `malformed` one whose
 * contents are never repeated, or `null` when no record can be read.
 */
export type BuildTarget =
  | { kind: 'valid'; mode: (typeof BUILD_TARGET_MODES)[number]; cloudOrigin: string }
  | { kind: 'malformed' }

/**
 * Reduces a recorded target to the secret-free form the artifact may carry.
 *
 * The record comes from the bundle, so it is untrusted text. The mode must be
 * one of the build's own modes. The origin must be an http(s) origin with no
 * credentials, query, fragment or path, within a bounded length; it is emitted
 * as `URL.origin`, never as the recorded string. A value that fails any of this
 * is rejected whole: nothing of it is echoed, because a redaction pattern can
 * miss a credential-bearing spelling that a rejection cannot.
 */
export function parseBuildTarget(value: unknown): BuildTarget {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return { kind: 'malformed' }
  }
  const { mode, cloudOrigin } = value as { mode?: unknown; cloudOrigin?: unknown }
  const recordedMode = BUILD_TARGET_MODES.find((allowed) => allowed === mode)
  if (recordedMode === undefined) return { kind: 'malformed' }
  if (typeof cloudOrigin !== 'string' || cloudOrigin.length > BUILD_TARGET_MAX_TEXT) {
    return { kind: 'malformed' }
  }
  let url: URL
  try {
    url = new URL(cloudOrigin)
  } catch {
    return { kind: 'malformed' }
  }
  const originOnly =
    (url.protocol === 'https:' || url.protocol === 'http:') &&
    url.username === '' &&
    url.password === '' &&
    url.search === '' &&
    url.hash === '' &&
    url.pathname === '/' &&
    url.origin.length <= BUILD_TARGET_MAX_ORIGIN
  if (!originOnly) return { kind: 'malformed' }
  return { kind: 'valid', mode: recordedMode, cloudOrigin: url.origin }
}

/** The bundle's own recorded build target (the cloud origin it was built for). */
function readBuildTarget(installedApp: string): Effect.Effect<BuildTarget | null> {
  return hostSync(() =>
    readFileSync(
      join(installedApp, 'Contents', 'Resources', 'app', 'client', 'adea-desktop-target.json'),
      'utf8'
    )
  ).pipe(
    Effect.map((text): BuildTarget | null => {
      if (text.length > BUILD_TARGET_MAX_TEXT) return { kind: 'malformed' }
      try {
        return parseBuildTarget(JSON.parse(text))
      } catch {
        return { kind: 'malformed' }
      }
    }),
    Effect.orElseSucceed(() => null)
  )
}

/** The artifact's wording for a target: only the validated mode and origin, or a fixed phrase. */
function describeBuildTarget(target: BuildTarget | null): string {
  if (target === null) return 'the recorded target is missing (no origin)'
  if (target.kind === 'malformed') {
    return 'the recorded target is malformed and its contents are not recorded here'
  }
  return `the recorded target is ${target.mode} (${target.cloudOrigin})`
}

/** The bundle's own identity record; a record that cannot be read or parsed is absent. */
function readBundleIdentity(
  appBundle: string
): Effect.Effect<{ identifier?: unknown; channel?: unknown } | null> {
  return hostSync(
    () =>
      JSON.parse(
        readFileSync(join(appBundle, 'Contents', 'Resources', 'version.json'), 'utf8')
      ) as { identifier?: unknown; channel?: unknown }
  ).pipe(Effect.orElseSucceed(() => null))
}

/** The identifier the installed bundle carries. */
function readBundleIdentifier(appBundle: string): Effect.Effect<string | null> {
  return readBundleIdentity(appBundle).pipe(
    Effect.map((identity) =>
      typeof identity?.identifier === 'string' ? identity.identifier : null
    )
  )
}

/** The channel the installed bundle was built for. */
function readBundleChannel(installedApp: string): Effect.Effect<string> {
  return readBundleIdentity(installedApp).pipe(
    Effect.map((identity) => (typeof identity?.channel === 'string' ? identity.channel : 'dev'))
  )
}

/** The `adea://` URL-scheme registration the installed bundle declares. */
function bundleDeclaresScheme(installedApp: string): Effect.Effect<boolean> {
  return hostSync(() => readFileSync(join(installedApp, 'Contents', 'Info.plist'), 'utf8')).pipe(
    Effect.map((plist) => plist.includes(`<string>${INSTALLED_APP_SCHEME}</string>`)),
    Effect.orElseSucceed(() => false)
  )
}

export type RunningApp = {
  /** The installed application's launcher process. */
  pid: number
  /** The installed application's log, as the launcher wrote it. */
  logPath: string
  /** The number of log writes that failed. */
  logWriteFailures: () => number
  /** The problems the finalization recorded: a teardown that did not complete. */
  teardownProblems?: () => readonly string[]
  /**
   * Stops the installed application, lets its output drain, and closes its
   * log descriptor.
   *
   * The call is AWAITABLE and resolves only when the process has gone, its
   * trailing output has been accounted for, and the descriptor is closed. A
   * verdict that is taken before it resolves can miss the final close failure
   * and the last bytes the process wrote.
   */
  stop(): Promise<void>
}

/**
 * The probe that reports whether the application process has gone.
 *
 * It is a structural type, so a test can inject a process that never exits.
 */
export type ProcessExitProbe = {
  readonly exitCode: number | null
  readonly signalCode: NodeJS.Signals | null
  once(event: string, listener: () => void): unknown
  off(event: string, listener: () => void): unknown
}

/**
 * The probe for one output stream of the application.
 *
 * It is a structural type, so a test can inject a stream that never ends.
 */
export type OutputStreamProbe = {
  once(event: string, listener: () => void): unknown
  removeListener?(event: string, listener: () => void): unknown
  readonly destroyed?: boolean
  readonly readableEnded?: boolean
}

/**
 * What one teardown step achieved, and what it could not achieve.
 *
 * A timeout is a FAILURE of the teardown, never a successful wait: a process
 * that did not exit, or a stream that did not end, may still produce output
 * after the log descriptor is closed.
 */
export type TeardownOutcome = Readonly<{
  /** Whether the step completed. */
  completed: boolean
  /** The fixed reasons the step did not complete. */
  problems: readonly string[]
}>

/**
 * Waits for the application process to go, bounded.
 *
 * The bound keeps a stuck process from hanging the run — and the bound is a
 * FAILURE, not a success: the outcome says the process was not observed to
 * exit, so the caller can record it before the verdict is taken.
 */
export const waitForProcessExitEffect = (
  probe: ProcessExitProbe,
  timeoutMs = 10_000
): Effect.Effect<TeardownOutcome> =>
  Effect.suspend(() => {
    if (probe.exitCode !== null || probe.signalCode !== null) {
      return Effect.succeed<TeardownOutcome>({ completed: true, problems: [] })
    }
    const exited = Effect.callback<TeardownOutcome>((resume) => {
      const onExit = () => {
        probe.off('exit', onExit)
        resume(Effect.succeed({ completed: true, problems: [] }))
      }
      probe.once('exit', onExit)
      return Effect.sync(() => {
        probe.off('exit', onExit)
      })
    })
    const timedOut = Effect.sleep(timeoutMs).pipe(
      Effect.as<TeardownOutcome>({
        completed: false,
        problems: [`the application process did not exit within ${timeoutMs}ms`],
      })
    )
    return Effect.raceFirst(exited, timedOut)
  })

/** Waits for the application process to go, bounded (see `waitForProcessExitEffect`). */
export function waitForProcessExit(
  probe: ProcessExitProbe,
  timeoutMs = 10_000
): Promise<TeardownOutcome> {
  return runHostEffect(waitForProcessExitEffect(probe, timeoutMs))
}

/** How one output stream ended: nothing when it drained, otherwise the fixed reason it did not. */
function drainOutputStream(
  stream: OutputStreamProbe | null | undefined,
  index: number,
  timeoutMs: number
): Effect.Effect<string | undefined> {
  return Effect.suspend(() => {
    // A missing stream, or one that has already ended, is drained.
    if (!stream || stream.readableEnded === true) return Effect.succeed(undefined)
    // A stream that is already destroyed and never ended is a failed drain: its trailing bytes
    // were discarded.
    if (stream.destroyed === true) {
      return Effect.succeed(
        `the application's output stream ${index} was destroyed before it ended`
      )
    }
    const settled = Effect.callback<string | undefined>((resume) => {
      const detach = () => {
        stream.removeListener?.('end', onEnd)
        stream.removeListener?.('close', onClose)
        stream.removeListener?.('error', onError)
      }
      const finish = (problem?: string) => {
        detach()
        resume(Effect.succeed(problem))
      }
      const onEnd = () => finish()
      const onClose = () =>
        finish(`the application's output stream ${index} closed before it ended`)
      // The stream's own failure is recorded as a fixed reason; the error itself is never carried
      // into the artifact.
      const onError = () => finish(`the application's output stream ${index} failed while draining`)
      stream.once('end', onEnd)
      stream.once('close', onClose)
      stream.once('error', onError)
      return Effect.sync(detach)
    })
    const timedOut = Effect.sleep(timeoutMs).pipe(
      Effect.as(`the application's output stream ${index} did not end within ${timeoutMs}ms`)
    )
    return Effect.raceFirst(settled, timedOut)
  })
}

/**
 * Waits for the application's output streams to end, bounded.
 *
 * The trailing bytes a process writes as it goes down are part of the
 * evidence, so the drain is awaited before the descriptor is closed — and
 * only a CONFIRMED readable end counts as a successful drain.
 *
 * A stream that is destroyed before it ended, a stream that closes before it
 * ended, a stream that fails, and a stream that does not end within the
 * bound are all FAILURES of the teardown: in each of them the trailing bytes
 * may have been discarded, so the run may not record a clean verdict. The
 * failure reasons are fixed and carry no stream text, so a path, a value or
 * an error message cannot reach the artifact.
 */
export const drainOutputStreamsEffect = (
  streams: readonly (OutputStreamProbe | null | undefined)[],
  timeoutMs = 5_000
): Effect.Effect<TeardownOutcome> =>
  Effect.all(
    streams.map((stream, index) => drainOutputStream(stream, index, timeoutMs)),
    { concurrency: 'unbounded' }
  ).pipe(
    Effect.map((outcomes) => {
      const problems = outcomes.filter((problem): problem is string => problem !== undefined)
      // oxlint-disable-next-line unicorn/no-array-sort -- ES2022 library target
      return { completed: problems.length === 0, problems: [...problems].sort() }
    })
  )

/** Waits for the application's output streams to end, bounded (see `drainOutputStreamsEffect`). */
export function drainOutputStreams(
  streams: readonly (OutputStreamProbe | null | undefined)[],
  timeoutMs = 5_000
): Promise<TeardownOutcome> {
  return runHostEffect(drainOutputStreamsEffect(streams, timeoutMs))
}

/**
 * The dependencies of one launch's finalization.
 *
 * Everything is injected, so the teardown's behaviour — including its
 * timeouts — can be exercised without an application.
 */
export type FinalizingStopDependencies = {
  /** Signals the application to stop. */
  signal: () => void
  /** The probe that reports whether the application exited. */
  exit: ProcessExitProbe
  /** The application's output streams. */
  streams: readonly (OutputStreamProbe | null | undefined)[]
  /** Closes the application's log descriptor. */
  close: () => void
  /** The ledger the teardown failures are recorded in. */
  ledger: LogFailureLedger
  /** The bounds of the two waits, in milliseconds. */
  bounds?: { exit?: number; drain?: number }
}

/**
 * One launch's finalization.
 *
 * `stop()` is idempotent AND shared: repeated and concurrent callers await
 * the SAME in-flight finalization, so the descriptor is closed once and the
 * teardown's failures are recorded once.
 */
export type FinalizingStop = {
  /** Stops the launch; repeated and concurrent callers await the same work. */
  stop: () => Promise<void>
  /** The problems the finalization recorded. */
  problems: () => readonly string[]
}

/**
 * Creates one launch's finalization.
 *
 * The order is fixed: signal, wait for the exit, drain the output, close the
 * descriptor, and record whatever did not complete. A teardown that did not
 * complete is a failure of the run's evidence — output may still arrive after
 * the descriptor is closed — and it is recorded before the verdict is taken.
 */
export function createFinalizingStop(dependencies: FinalizingStopDependencies): FinalizingStop {
  const problems: string[] = []
  let inFlight: Promise<void> | undefined
  return {
    stop() {
      inFlight ??= runHostEffect(finalizeLaunchEffect(dependencies, problems))
      return inFlight
    },
    problems: () => problems,
  }
}

/** One launch's finalization, in its fixed order, recording what did not complete. */
function finalizeLaunchEffect(
  dependencies: FinalizingStopDependencies,
  problems: string[]
): Effect.Effect<void, HostOperationFailure> {
  return Effect.gen(function* () {
    yield* hostSync(() => dependencies.signal()).pipe(
      // The process may already be gone.
      Effect.ignore
    )
    const exit = yield* waitForProcessExitEffect(dependencies.exit, dependencies.bounds?.exit)
    const drain = yield* drainOutputStreamsEffect(dependencies.streams, dependencies.bounds?.drain)
    yield* hostSync(() => dependencies.close())
    yield* Effect.sync(() => {
      for (const problem of [...exit.problems, ...drain.problems]) {
        problems.push(problem)
        dependencies.ledger.record()
      }
    })
  })
}

/**
 * Finalizes EVERY launch and only then decides the verdict.
 *
 * Each launch is stopped, drained and closed — and the ledger is snapshotted
 * AFTER every one of them is finished. A verdict taken earlier could miss the
 * final close failure and the trailing output of the last launch.
 */
export const finalizeAndAssessLaunchesEffect = (
  launches: readonly RunningApp[],
  ledger: LogFailureLedger
): Effect.Effect<{
  failures: number
  completeness: { status: AcceptanceStatus; actual: string }
}> =>
  Effect.gen(function* () {
    for (const app of launches) {
      yield* hostNative(() => app.stop()).pipe(
        // A stop that fails means the launch's output may never have been
        // written in full: that is a failure of the run's evidence, and it is
        // counted before the verdict is taken.
        Effect.catch(() => Effect.sync(() => ledger.record()))
      )
    }
    const failures = ledger.count()
    return { failures, completeness: assessLogCompleteness(failures, launches.length) }
  })

/** Finalizes EVERY launch and only then decides the verdict (see `finalizeAndAssessLaunchesEffect`). */
export function finalizeAndAssessLaunches(
  launches: readonly RunningApp[],
  ledger: LogFailureLedger
): Promise<{
  failures: number
  completeness: { status: AcceptanceStatus; actual: string }
}> {
  return runHostEffect(finalizeAndAssessLaunchesEffect(launches, ledger))
}

/**
 * The rows that need the installed application to be running, as pending rows.
 *
 * Each keeps its own expectation, so the record says what was NOT proved and
 * why, instead of silently dropping the row.
 */
export function launchDependentRows(missing: string): AcceptanceCheck[] {
  const expectations: Record<string, string> = {
    'installed-application-serves-its-own-client':
      'the installed application answers on its own loopback origin with the client it was packaged with',
    'the-served-client-is-the-installed-build':
      'the served document is the packaged client with the desktop bridge injected',
    'the-installed-bridge-is-served':
      "the installed application's bridge script is served by the installed application",
    'the-installed-cloud-proxy-answers':
      "the installed application's own same-origin proxy forwards to the cloud it recorded",
    'the-operating-system-hands-the-callback-to-the-installed-app':
      'the operating system routes an adea:// callback into the installed application, which answers it with a typed decision',
    'the-installed-application-traffic-stayed-on-the-loopback-interface':
      'every TCP peer of the installed application is on the loopback interface',
    'the-installed-application-relaunches-with-its-own-state':
      'the installed application starts again and keeps its state directory, owner-only',
    'the-run-log-recorded-everything':
      "every launch of the installed application wrote its output to the run's own log, with no failed write",
    'the-installed-application-survives-an-unreachable-cloud':
      'the installed application keeps serving and reports the cloud as unreachable instead of failing',
    'the-installed-application-recovers-when-the-cloud-returns':
      'the installed application reaches the cloud again without a restart',
  }
  return [
    ...LAUNCH_DEPENDENT_ROW_IDS.map((id) =>
      acceptanceRow({
        id,
        expected: expectations[id] ?? 'the installed application does the thing',
        actual: `not launched: ${missing}`,
        status: 'pending',
        evidence: 'installed-app',
      })
    ),
    ...[...INSTALLED_APP_UI_ROW_IDS, ...INSTALLED_APP_OPTIONAL_VIEW_ROW_IDS].map((id) =>
      acceptanceRow({
        id,
        expected: 'the client the installed application serves renders this flow',
        actual: `not launched: ${missing}`,
        status: 'pending',
        evidence: 'installed-app-origin',
      })
    ),
  ]
}

export type AcceptanceRun = {
  checks: AcceptanceCheck[]
  artifact: Record<string, unknown>
}

/** The dependencies the lane takes; the default dependencies are the real ones. */
export type InstalledAppAcceptanceDependencies = {
  bundle: string
  profile: AcceptanceProfile
  /**
   * The evidence about the run's native profile isolation. The lane computes
   * the decision from it through the supported-contract registry; an injected
   * decision is not accepted, because a decision is not evidence.
   */
  isolationEvidence?: IsolationEvidence
  /** Starts the installed application; returns the running application. */
  launch?: (profile: AcceptanceProfile, ledger: LogFailureLedger, index: number) => RunningApp
  /** Fetches a path from the installed application's origin. */
  fetchFromApp?: (path: string) => Promise<{ status: number; body: string }>
  /** Hands an `adea://` URL to the operating system. */
  openUrl?: (url: string) => void
  /** Runs the UI rows against the installed application's origin. */
  runUiRows?: (origin: string) => Promise<AcceptanceCheck[]>
  /** Stops the local cloud and reports whether it stopped. */
  stopCloud?: () => Promise<boolean>
  /** Starts the local cloud again. */
  startCloud?: () => Promise<boolean>
}

/** The installed-application acceptance lane as one program (see `runInstalledAppAcceptance`). */
export const runInstalledAppAcceptanceEffect = (
  dependencies: InstalledAppAcceptanceDependencies
): Effect.Effect<AcceptanceRun, HostOperationFailure> =>
  Effect.gen(function* () {
    const checks: AcceptanceCheck[] = []
    const add = (check: AcceptanceCheck) => {
      checks.push(check)
      // The row log is this lane's own report, not a test runner's verdict. A
      // line that opens with the bare token `FAIL` is read as a failing test by
      // every CI log scanner, and these rows are printed while the lane's own
      // tests run — so the status is namespaced and spelled with the same
      // vocabulary the artifact uses, and no line can be mistaken for a verdict.
      console.log(
        `installed-app acceptance: row ${check.status.padEnd(7)} ${check.id}: ${check.actual}`
      )
    }
    const profile = dependencies.profile

    // 1. The installed bundle's own identity.
    const target = yield* readBuildTarget(profile.installedApp)
    const scheme = yield* bundleDeclaresScheme(profile.installedApp)
    add(
      acceptanceRow({
        id: 'installed-bundle-identity',
        expected: `the installed bundle declares the ${INSTALLED_APP_SCHEME} URL scheme and carries its build target record`,
        actual: scheme
          ? `the scheme is declared; ${describeBuildTarget(target)}`
          : 'the installed bundle does not declare the URL scheme',
        status: scheme && target?.kind === 'valid' ? 'pass' : 'fail',
        evidence: 'host',
      })
    )

    // 2. The launch gate.
    //
    // Launching the installed application makes the native renderer write its
    // profile into the REAL user's Application Support directory: the
    // disposable HOME the lane sets does not move that path, and the devkit
    // exposes no per-run root. A path that did not exist before the run proves
    // nothing — a real installation can create or use it concurrently — so the
    // lane does not launch on that basis. Without a proved isolation route the
    // lane records every row that needs the running application as PENDING, with
    // the exact contract that is missing, and touches nothing.
    const evidence =
      dependencies.isolationEvidence ??
      (yield* isolationEvidenceForBundleEffect(profile.installedApp))
    const isolation = assessNativeProfileIsolation(evidence)
    if (!isolation.isolated) {
      const pending = launchDependentRows(isolation.missing ?? 'the isolation contract is unknown')
      for (const row of pending) add(row)
      const summary = summarizeAcceptance(checks)
      return {
        checks,
        artifact: {
          summary,
          origin: INSTALLED_APP_ORIGIN,
          bundle: redactRecordedText(dependencies.bundle),
          profileRoot: redactRecordedText(profile.root),
          competingCopies: [],
          isolation: {
            isolated: isolation.isolated,
            missing: isolation.missing,
            profilePath: redactRecordedText(isolation.profilePath),
          },
          launched: false,
          checks,
        },
      }
    }

    // 3. The gate proved the native profile isolated, so the rows that need the
    //    running application are the native half's work.
    return yield* runLaunchedAcceptanceEffect(
      {
        bundle: dependencies.bundle,
        profile,
        isolationEvidence: evidence,
        checks,
        add,
        dependencies,
      },
      realNativeTools
    )
  })

/**
 * Runs the installed-application acceptance lane.
 *
 * Every dependency the lane needs is injected, so the decision logic can be
 * exercised without an installed application, a browser, or an operating
 * system. The default dependencies are the real ones.
 */
export function runInstalledAppAcceptance(
  dependencies: InstalledAppAcceptanceDependencies
): Promise<AcceptanceRun> {
  return runHostEffect(runInstalledAppAcceptanceEffect(dependencies))
}

/**
 * The artifact path a run uses when the caller names none.
 *
 * It is OUTSIDE the run's own directory, so the teardown that removes the
 * directory never removes the evidence the run produced.
 */
export function defaultArtifactPath(root: DisposableRoot): string {
  return join(root.parent, `${basename(root.path)}-installed-app-acceptance.json`)
}

/**
 * The lane's entry point, as a program that answers the process exit code.
 *
 * It reads its arguments from `argv` and exits nothing itself.
 */
export const mainEffect = (
  argv: readonly string[] = process.argv
): Effect.Effect<number, HostOperationFailure> =>
  Effect.gen(function* () {
    const bundle = argValue('--app-bundle', argv)
    const artifactPath = argValue('--artifact', argv)
    const profileParent = argValue('--profile-parent', argv) ?? tmpdir()
    if (!bundle) {
      console.error(
        'usage: installed-app-acceptance.ts --app-bundle <path> [--artifact <path>] [--profile-parent <dir>]'
      )
      return 2
    }

    // The DECISION comes first, and it is side-effect free: the preflight reads
    // the bundle's own identity and touches nothing else. Before this point
    // the lane has NOT copied the bundle, NOT registered it with
    // LaunchServices, NOT launched anything and NOT touched the real user's
    // profile.
    const evidence = yield* isolationEvidenceForBundleEffect(resolve(bundle))
    const isolation = assessNativeProfileIsolation(evidence)
    if (!isolation.isolated) {
      const preflight = yield* runInstalledAppPreflightEffect({ bundle: resolve(bundle), evidence })
      const destination =
        artifactPath ??
        join(profileParent, `adea-acceptance-preflight-${randomUUID().slice(0, 8)}.json`)
      yield* hostSync(() => {
        mkdirSync(dirname(destination), { recursive: true })
        writeFileSync(destination, `${JSON.stringify(preflight.artifact, null, 2)}\n`)
      })
      console.error(
        `installed-app acceptance: ${isolation.missing}; the application is NOT installed, NOT registered and NOT launched, and every row that needs it stays pending`
      )
      console.log(
        `installed-app acceptance: ${JSON.stringify(preflight.artifact.summary)} -> ${destination}`
      )
      return 1
    }

    const { exitCode } = yield* runNativeAcceptanceEntryEffect(
      {
        bundle: resolve(bundle),
        profileParent,
        artifactPath,
        evidence,
        stopCloudCommand: argValue('--cloud-stop-command', argv),
        startCloudCommand: argValue('--cloud-start-command', argv),
      },
      realNativeTools
    )
    return exitCode
  })

/** The lane's entry point. */
export async function main(): Promise<void> {
  process.exit(await runHostEffect(mainEffect(process.argv)))
}

if (import.meta.main) {
  await runHostMain(
    mainEffect(process.argv).pipe(Effect.flatMap((code) => Effect.sync(() => process.exit(code))))
  )
}
