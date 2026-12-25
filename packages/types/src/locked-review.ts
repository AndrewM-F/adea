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
 * - The guest reaches only `LOCKED_REVIEW_HOSTS`, the review agent's own model provider. Every
 *   other host the runner's policy allows is denied for this sandbox alone, and the start fails
 *   when that policy cannot be read or a host stays open. Forges, package registries and the
 *   relay behind a person's claude.ai connectors are all outside it.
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

/** The one agent a locked review runs: the one its device runs qualified. */
export const LOCKED_REVIEW_AGENT = { harness: 'claude-code', command: 'claude' } as const
/** The kit that puts it in the guest; a locked review's sandbox gets no other. */
export const LOCKED_REVIEW_KIT = 'docker.io/sbx/claude-mixin:latest'

/**
 * The only hosts a locked guest may reach: Claude Code's model API and its sign-in. Not the other
 * hosts Docker's own policy groups with them: `mcp-proxy.anthropic.com` carries a person's
 * claude.ai connectors, which can write to outside services.
 */
export const LOCKED_REVIEW_HOSTS = ['api.anthropic.com', 'platform.claude.com'] as const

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
  | 'network_unknown'
  | 'network_open'
  | 'probe_failed'

export const LOCKED_PROOF_MESSAGES: Readonly<Record<LockedProofFailure, string>> = {
  mounts_unknown: 'Docker Sandboxes did not list the sandbox mounts, so the lock is not proven.',
  source_not_mounted: 'The project is not mounted read-only in the sandbox.',
  writable_mount: 'The sandbox has a writable folder from this computer.',
  writable_source: 'The project can be written from inside the sandbox.',
  credential_present: 'The sandbox can see a credential from this computer.',
  network_unknown: 'Docker Sandboxes did not list its network policy, so the lock is not proven.',
  network_open: 'The sandbox can reach more than its model provider.',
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

// ─── Network ─────────────────────────────────────────────────────────────────

/** One network rule of the runner's policy (`sbx policy ls --json`), one host pattern each. */
export type RunnerNetworkRule = Readonly<{
  decision: 'allow' | 'deny'
  /** A host or pattern as the runner writes it: `host`, `host:443`, `*.host`, `**.host:443`. */
  resource: string
  /** The one sandbox the rule is for; absent is every sandbox. */
  sandbox?: string
}>

function hostOf(resource: string): string {
  return resource.toLowerCase().replace(/:(?:\d+|\*)$/, '')
}

/** Whether a rule's pattern covers `host`. Anything it cannot read counts as covering it. */
function covers(resource: string, host: string): boolean {
  const pattern = hostOf(resource)
  if (pattern === host) return true
  // A plain host or an address range names no other host; any other word may mean all of them.
  if (!pattern.includes('*')) return !/^[a-z0-9:[\]_-]*[.:][a-z0-9.:[\]/_-]*$/.test(pattern)
  const wildcard = /^\*{1,2}\.([a-z0-9.-]+)$/.exec(pattern)
  return wildcard ? host.endsWith(`.${wildcard[1]!}`) : true
}

/**
 * The denies still missing for one sandbox to reach only `LOCKED_REVIEW_HOSTS`: every
 * allow rule that reaches it, but for those hosts named exactly and what is denied already. A deny always wins in the runner's policy, so a pattern that
 * also covers one of those hosts cannot be denied without cutting the agent off: no lock.
 */
export function lockedNetworkDenies(
  rules: readonly RunnerNetworkRule[] | undefined,
  sandbox: string
): Readonly<{ denies: readonly string[] } | { failure: LockedProofFailure }> {
  if (!rules) return { failure: 'network_unknown' }
  const reaches = (rule: RunnerNetworkRule) =>
    rule.sandbox === undefined || rule.sandbox === sandbox
  const denied = new Set(
    rules.filter((rule) => rule.decision === 'deny' && reaches(rule)).map((rule) => rule.resource)
  )
  const denies = new Set<string>()
  for (const rule of rules) {
    if (rule.decision !== 'allow' || !reaches(rule)) continue
    if ((LOCKED_REVIEW_HOSTS as readonly string[]).includes(hostOf(rule.resource))) continue
    if (LOCKED_REVIEW_HOSTS.some((host) => covers(rule.resource, host)))
      return { failure: 'network_open' }
    if (!denied.has(rule.resource)) denies.add(rule.resource)
  }
  return { denies: [...denies].toSorted() }
}

/** Whether the policy, read again after the denies, denies every other host it allows. */
export function proveLockedNetwork(
  rules: readonly RunnerNetworkRule[] | undefined,
  sandbox: string
): LockedProofFailure | undefined {
  const missing = lockedNetworkDenies(rules, sandbox)
  if ('failure' in missing) return missing.failure
  return missing.denies.length === 0 ? undefined : 'network_open'
}

/**
 * Hosts the lock check asks for from the guest, each of which the runner must refuse: forges, the
 * connector relay, a package registry and a host no rule names.
 */
const LOCKED_REFUSED_HOSTS = [
  'github.com',
  'api.github.com',
  'gitlab.com',
  'mcp-proxy.anthropic.com',
  'registry.npmjs.org',
  'example.com',
] as const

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
 * folder are not writable, no credential variable is set, git has no credential helper or
 * stored credentials, and the runner refuses each host in `LOCKED_REFUSED_HOSTS` (its proxy
 * answers 403 itself; no answer at all is refused too). It only reads; it prints `ADEA_LOCK=<result>` and exits non-zero on a
 * failure.
 */
export const LOCKED_GUEST_PROBE = [
  'if [ -w "$1" ] || [ -w "$1/.git" ]; then echo ADEA_LOCK=writable_source; exit 3; fi',
  `for v in ${LOCKED_CREDENTIAL_VARIABLES.join(' ')}; do`,
  ' if [ -n "$(printenv "$v")" ]; then echo ADEA_LOCK=credential_present; exit 4; fi',
  'done',
  'if git config --global --get-regexp "^credential" >/dev/null 2>&1 || [ -s "$HOME/.git-credentials" ]; then echo ADEA_LOCK=credential_present; exit 4; fi',
  'command -v curl >/dev/null 2>&1 || { echo ADEA_LOCK=probe_failed; exit 5; }',
  `for h in ${LOCKED_REFUSED_HOSTS.join(' ')}; do`,
  ` c=$(curl -s -o /dev/null -m 8 -w '%{http_code}' "https://$h/" 2>/dev/null)`,
  ' case "$c" in 403|000) ;; *) echo ADEA_LOCK=network_open; exit 6;; esac',
  'done',
  'echo ADEA_LOCK=ok',
].join('\n')

/** The lock check's answer: undefined when proven, else why not. */
export function readLockedGuestProbe(
  exitCode: number,
  stdout: string
): LockedProofFailure | undefined {
  const result = /ADEA_LOCK=([a-z_]+)/.exec(stdout)?.[1]
  if (exitCode === 0 && result === 'ok') return undefined
  if (result === 'writable_source' || result === 'credential_present' || result === 'network_open')
    return result
  return 'probe_failed'
}
