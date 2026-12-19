/*
 * Locked review (adea#452): a session launched to inspect an approved checkout and return
 * findings, with no way to change the person's project. A prompt, a rules file, a worktree or a
 * hidden button is not enforcement, so a locked session runs only where the host's own runner
 * enforces it, and only on a host a device run qualified:
 *
 * - The project is mounted read-only by the runner (Docker Sandboxes' clone source is a read-only
 *   mount at `/run/sandbox/source`), and the session works in an isolated scratch clone in the
 *   guest. Nothing the guest does reaches the host checkout.
 * - The guest gets no host credentials: no SSH agent, no forge token, no shared sign-in folder.
 *   With the source read-only and no forge credentials, it cannot push.
 * - Every process the agent starts is in the same guest, so child launches inherit the lock. A
 *   child that asks for write access is refused: writing is a separate launch.
 * - Network and external-write limits are the runner's policy; only a qualification run proves
 *   them, so a host without one is unsupported.
 *
 * Access is bound at launch with the host and mode (`assertExecutionUnchanged`): a reconnect that
 * comes back with other access has not restored the session. Locked is not the approval-gated
 * write of adea#448: there a person can allow a write; here no write exists to allow.
 *
 * Pure and small, like `execution-mode`: the desktop host and every client share one rule.
 */
import { ExecutionError, type ExecutionMode, type SessionAccess } from './execution-mode'
import { parseFolderHostId, type FolderHostId } from './machine-host'

/** The one label a locked session and each tool it withholds show. */
export const LOCKED_REVIEW_LABEL = 'Locked review'

// ─── Guarantees and mechanisms ───────────────────────────────────────────────

/** What a locked session must have, every one of them, before it may start. */
export const LOCKED_REVIEW_GUARANTEES = [
  /** The runner mounts the project read-only; the host checkout cannot change. */
  'immutable_project',
  /** Writes the agent needs go to a scratch copy inside the guest, discarded with it. */
  'isolated_scratch',
  /** No host credential (SSH agent, forge token, shared sign-in folder) enters the guest. */
  'least_privilege_credentials',
  /** Nothing the guest holds can push: no writable remote, no forge credentials. */
  'no_push',
  /** No tool in the guest can write to an outside service. */
  'no_external_write',
  /** The guest reaches only the hosts the runner's policy allows. */
  'restricted_network',
  /** Every process the agent starts runs under the same restrictions. */
  'child_inherit',
] as const
type LockedReviewGuarantee = (typeof LOCKED_REVIEW_GUARANTEES)[number]

/** How a host enforces a locked session. A new adapter is unsupported until a device run qualifies it. */
const LOCKED_REVIEW_MECHANISMS = ['docker_sandbox_clone'] as const
type LockedReviewMechanism = (typeof LOCKED_REVIEW_MECHANISMS)[number]

/**
 * What a device run proved for one mechanism on one platform and runner version, every guarantee
 * named. `evidence` names the qualification record (a test-suite merge request or job).
 */
export type LockedReviewQualification = Readonly<{
  mechanism: LockedReviewMechanism
  platform: string
  /** `process.arch`; absent covers every architecture of the platform. */
  arch?: string
  /** The oldest runner version the run covered. */
  minVersion: string
  guarantees: readonly LockedReviewGuarantee[]
  evidence: string
}>

/**
 * The hosts a device run qualified. Empty until the first run of the #452 device script passes:
 * until then every host reports locked review as unsupported, and no locked session starts.
 */
export const LOCKED_REVIEW_QUALIFICATIONS: readonly LockedReviewQualification[] = []

// ─── Capability ──────────────────────────────────────────────────────────────

/** Why a host cannot start a locked session. */
export type LockedReviewUnavailableReason =
  | 'host_offline'
  /** An SSH or directly paired machine: its runner is not one ADEA drives for this. */
  | 'host_kind'
  /** Only a Sandbox can be locked: a folder or worktree is the person's own files. */
  | 'mode'
  /** The runner is not ready on this host. */
  | 'provider_unavailable'
  /** No device run qualified this platform and runner version. */
  | 'not_qualified'

export const LOCKED_REVIEW_UNAVAILABLE_HINTS: Readonly<
  Record<LockedReviewUnavailableReason, string>
> = {
  host_offline: 'This machine is offline.',
  host_kind: 'Locked review runs on this computer only.',
  mode: 'Locked review runs in a Sandbox.',
  provider_unavailable: 'Locked review needs Docker Sandboxes.',
  not_qualified: 'Locked review is not qualified on this computer yet.',
}

export type LockedReviewCapability =
  | Readonly<{
      state: 'ready'
      mechanism: LockedReviewMechanism
      qualification: LockedReviewQualification
    }>
  | Readonly<{ state: 'unsupported'; reason: LockedReviewUnavailableReason; hint: string }>

/** What the capability rule needs to know about a host. */
export type LockedReviewHostFacts = Readonly<{
  hostId: FolderHostId
  reachable: boolean
  /** `process.platform` of the host; unknown is never qualified. */
  platform?: string
  arch?: string
  /** The mode the session would run in. */
  mode: ExecutionMode
  /** Whether the Sandbox runner is ready on the host now. */
  sandboxReady: boolean
  /** The runner's version (`sbx version`), when known; unknown is never qualified. */
  runnerVersion?: string
}>

function unsupported(reason: LockedReviewUnavailableReason): LockedReviewCapability {
  return { state: 'unsupported', reason, hint: LOCKED_REVIEW_UNAVAILABLE_HINTS[reason] }
}

function versionParts(value: string): number[] | undefined {
  const match = /^v?(\d+(?:\.\d+)*)/.exec(value.trim())
  return match ? match[1]!.split('.').map(Number) : undefined
}

/** Dotted numeric versions, compared part by part; a version with no number is undefined. */
export function compareRunnerVersions(left: string, right: string): number | undefined {
  const a = versionParts(left)
  const b = versionParts(right)
  if (!a || !b) return undefined
  for (let index = 0; index < Math.max(a.length, b.length); index++) {
    const difference = (a[index] ?? 0) - (b[index] ?? 0)
    if (difference !== 0) return Math.sign(difference)
  }
  return 0
}

/**
 * Whether a host can start a locked session now. Ready only on this computer, in Sandbox, with the
 * runner ready, and with a qualification for this platform, architecture and runner version that
 * proves every guarantee. Anything unknown is unsupported; nothing falls back to an unlocked host.
 */
export function lockedReviewCapability(
  facts: LockedReviewHostFacts,
  qualifications: readonly LockedReviewQualification[] = LOCKED_REVIEW_QUALIFICATIONS
): LockedReviewCapability {
  if (!facts.reachable) return unsupported('host_offline')
  const host = parseFolderHostId(facts.hostId)
  if (!host || host.kind === 'ssh' || host.kind === 'direct') return unsupported('host_kind')
  if (facts.mode !== 'sandbox') return unsupported('mode')
  if (!facts.sandboxReady) return unsupported('provider_unavailable')
  const { platform, arch, runnerVersion } = facts
  if (!platform || !runnerVersion) return unsupported('not_qualified')
  const qualification = qualifications.find(
    (entry) =>
      entry.mechanism === 'docker_sandbox_clone' &&
      entry.platform === platform &&
      (entry.arch === undefined || entry.arch === arch) &&
      (compareRunnerVersions(runnerVersion, entry.minVersion) ?? -1) >= 0 &&
      LOCKED_REVIEW_GUARANTEES.every((guarantee) => entry.guarantees.includes(guarantee))
  )
  if (!qualification) return unsupported('not_qualified')
  return { state: 'ready', mechanism: qualification.mechanism, qualification }
}

// ─── Refusals ────────────────────────────────────────────────────────────────

/** What a locked session withholds, each with its own reason. */
export const LOCKED_REVIEW_ACTIONS = [
  'edit_file',
  'run_command',
  'stage',
  'commit',
  'push',
  'external_write',
  'open_port',
  'change_access',
  'writable_child',
  'unlocked_source',
] as const
export type LockedReviewAction = (typeof LOCKED_REVIEW_ACTIONS)[number]

export const LOCKED_REVIEW_ACTION_REASONS: Readonly<Record<LockedReviewAction, string>> = {
  edit_file: 'Locked review cannot edit files.',
  run_command: 'Locked review cannot open a terminal.',
  stage: 'Locked review cannot stage changes.',
  commit: 'Locked review cannot commit.',
  push: 'Locked review cannot push or fetch.',
  external_write: 'Locked review cannot write to other services.',
  open_port: 'Locked review cannot open ports.',
  change_access: 'Start a new session to make changes.',
  writable_child: 'Start a new session to make changes.',
  unlocked_source: 'Locked review starts from a read-only copy of the project.',
}

export class LockedReviewError extends ExecutionError {
  readonly reason: string
  constructor(readonly action: LockedReviewAction) {
    super('host_read_only', LOCKED_REVIEW_ACTION_REASONS[action])
    this.name = 'LockedReviewError'
    this.reason = LOCKED_REVIEW_ACTION_REASONS[action]
  }
}

/** Operations a locked session refuses, by the action each one is. */
const LOCKED_OPERATIONS: ReadonlyArray<readonly [RegExp, LockedReviewAction]> = [
  [
    /^dev\.(?:files\.(?:write|writeStream|create|delete|rename|copy)|machine\.fileWrite)$/,
    'edit_file',
  ],
  [/^dev\.sandbox\.saveFile$/, 'edit_file'],
  [/^guest\.fs\.write$/, 'edit_file'],
  [/^dev\.(?:terminal\.create|machine\.terminalCreate)$/, 'run_command'],
  [/^guest\.process\.spawn$/, 'run_command'],
  [/^dev\.git\.(?:stage|unstage|hunkStaging(?:Plan|Commit))$/, 'stage'],
  [/^dev\.sandbox\.gitIndex$/, 'stage'],
  [/^dev\.git\.(?:commit|discard(?:Plan|Commit)|restore(?:Plan|Commit))$/, 'commit'],
  [/^guest\.git\.write$/, 'commit'],
  [/^dev\.git\.(?:fetch|push(?:Plan|Commit))$/, 'push'],
  [/^dev\.browser\.laneCreate$/, 'open_port'],
  [/^guest\.port\.forward$/, 'open_port'],
]

/** The action a locked session refuses `operation` as, or undefined when it may run. */
export function lockedReviewActionOf(operation: string): LockedReviewAction | undefined {
  return LOCKED_OPERATIONS.find(([pattern]) => pattern.test(operation))?.[1]
}

/** Throws the operation's reason when a session of `access` may not run it. */
export function assertLockedOperationAllowed(access: SessionAccess, operation: string): void {
  if (access !== 'locked_read_only') return
  const action = lockedReviewActionOf(operation)
  if (action) throw new LockedReviewError(action)
}

/**
 * The access a child launch (a subagent, a harness the agent starts) gets: always its parent's
 * when the parent is locked. Asking a locked parent for a writable child is refused; a writable
 * session is a separate launch the person starts.
 */
export function childLaunchAccess(parent: SessionAccess, requested?: SessionAccess): SessionAccess {
  if (parent === 'locked_read_only') {
    if (requested === 'write') throw new LockedReviewError('writable_child')
    return 'locked_read_only'
  }
  return requested ?? parent
}

// ─── Launch proof ────────────────────────────────────────────────────────────

/** Where Docker Sandboxes mounts a clone's source in the guest. */
export const LOCKED_SOURCE_TARGET = '/run/sandbox/source'

/** One mount as the runner lists it (`sbx ls --json`). */
export type RunnerMount = Readonly<{ source: string; target: string; readOnly: boolean }>

/** Why a launched guest was not proven locked; the session is removed, never used. */
export type LockedProofFailure =
  | 'mounts_unknown'
  | 'source_not_mounted'
  | 'writable_mount'
  | 'writable_source'
  | 'credential_present'
  | 'probe_failed'

export const LOCKED_PROOF_MESSAGES: Readonly<Record<LockedProofFailure, string>> = {
  mounts_unknown: 'Docker Sandboxes did not list the sandbox mounts, so the lock is not proven.',
  source_not_mounted: 'The project is not mounted read-only in the sandbox.',
  writable_mount: 'The sandbox has a writable folder from this computer.',
  writable_source: 'The project can be written from inside the sandbox.',
  credential_present: 'The sandbox can see a credential from this computer.',
  probe_failed: 'The sandbox did not answer the lock check.',
}

/**
 * Whether the runner's own mount list proves the lock: the project is mounted read-only at the
 * clone source, and no folder of this computer is mounted writable. An unknown list is no proof.
 */
export function proveLockedMounts(
  mounts: readonly RunnerMount[] | undefined
): LockedProofFailure | undefined {
  if (!mounts) return 'mounts_unknown'
  if (mounts.some((mount) => !mount.readOnly)) return 'writable_mount'
  if (!mounts.some((mount) => mount.target === LOCKED_SOURCE_TARGET && mount.readOnly))
    return 'source_not_mounted'
  return undefined
}

/**
 * Credential variables the lock check refuses to find in the guest: an SSH agent and the forge,
 * cloud and package tokens a push or an external write would need. Names only; values never leave
 * the guest.
 */
export const LOCKED_CREDENTIAL_VARIABLES = [
  'SSH_AUTH_SOCK',
  'GH_TOKEN',
  'GITHUB_TOKEN',
  'GITLAB_TOKEN',
  'GL_TOKEN',
  'CI_JOB_TOKEN',
  'NPM_TOKEN',
  'AWS_ACCESS_KEY_ID',
  'AWS_SECRET_ACCESS_KEY',
  'AWS_SESSION_TOKEN',
  'GOOGLE_APPLICATION_CREDENTIALS',
  'AZURE_CLIENT_SECRET',
] as const

/**
 * The lock check run in the guest (`sh -c`, the source path as `$1`): the source and its git
 * folder are not writable, no credential variable is set, and git has no credential helper or
 * stored credentials. It only reads; it prints `ADEA_LOCK=<result>` and exits non-zero on a
 * failure.
 */
export const LOCKED_GUEST_PROBE = [
  'if [ -w "$1" ] || [ -w "$1/.git" ]; then echo ADEA_LOCK=writable_source; exit 3; fi',
  `for v in ${LOCKED_CREDENTIAL_VARIABLES.join(' ')}; do`,
  ' if [ -n "$(printenv "$v")" ]; then echo ADEA_LOCK=credential_present; exit 4; fi',
  'done',
  'if git config --global --get-regexp "^credential" >/dev/null 2>&1 || [ -s "$HOME/.git-credentials" ]; then echo ADEA_LOCK=credential_present; exit 4; fi',
  'echo ADEA_LOCK=ok',
].join('\n')

/** The lock check's answer: undefined when proven, else why not. */
export function readLockedGuestProbe(
  exitCode: number,
  stdout: string
): LockedProofFailure | undefined {
  const result = /ADEA_LOCK=([a-z_]+)/.exec(stdout)?.[1]
  if (exitCode === 0 && result === 'ok') return undefined
  if (result === 'writable_source' || result === 'credential_present') return result
  return 'probe_failed'
}
