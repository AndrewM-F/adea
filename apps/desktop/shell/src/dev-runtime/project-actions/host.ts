// Project actions host (adea#396): reads a worktree's `.adea/actions.json`, resolves it against
// this machine's per-project overrides, keeps owner approvals bound to each action's digest and
// to the repository's identity, and runs approved actions as argv in the worktree.
//
// Precedence is explicit and one-way: the repository declares actions and their defaults; this
// machine's per-project overrides (set by the owner here) may choose another default per kind,
// turn actions off, or turn the worktree setup off. An override never adds or edits a command, so
// nothing that runs comes from anywhere but the reviewed manifest.
//
// An approval binds scope, repository id, canonical repository root, the root's directory
// identity, the action id and its digest. Changing the action (argv, cwd, environment names,
// timeout, label or kind), or presenting it from another repository or a replaced checkout, reads
// as `changed` and the action does not run until it is approved again. Opening or cloning a
// repository runs nothing: the worktree setup runs only once the owner approved its exact digest.
import { signalHostProcess } from '../../flatpak-host'
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
  realpathSync,
} from 'node:fs'
import { randomUUID } from 'node:crypto'
import path from 'node:path'

import type {
  ProjectAction,
  ProjectActionApprovalState,
  ProjectActionKind,
  ProjectActionProblem,
  ProjectActionRun,
  ProjectActionSet,
  ProjectActionsOverrides,
} from '../../../../../../packages/types/src/dev-runtime'
import {
  PROJECT_ACTIONS_MANIFEST_PATH,
  PROJECT_ACTION_LOG_TAIL_MAX,
} from '../../../../../../packages/types/src/dev-runtime-project-actions'
import { nowIso, sameScope, type DevScope } from '../authority'
import { createDurableJsonStore } from '../host-store'
import {
  stepEnv,
  workflowDigest,
  type BootstrapApproval,
  type BootstrapWorkflow,
} from '../worktrees/bootstrap'
import {
  directoryIdentity,
  proveWorktreeRegistration,
  sameIdentity,
  type FileIdentityValue,
} from '../worktrees/identity'
import {
  PROJECT_ACTIONS_MANIFEST_MAX_BYTES,
  PROJECT_ACTION_DEFAULT_TIMEOUT_SECONDS,
  actionDigest,
  argvProblem,
  parseProjectActionsManifest,
  type ManifestAction,
  type ProjectActionsManifest,
} from './manifest'
import { devError } from '../dev-error'

/** A non-dev run that prints more than this is stopped (the bootstrap output cap). */
const PROJECT_ACTION_OUTPUT_CAP_BYTES = 10 * 1024 * 1024
/** Runs at once on this machine, across every worktree. */
const MAX_RUNNING = 8
/** Finished runs kept per worktree (newest first) for the log view. */
const RUNS_KEPT_PER_WORKTREE = 20
/** Approved digests kept per action, so two branches' versions can both stay approved. */
const DIGESTS_KEPT_PER_ACTION = 8
const KILL_GRACE_MS = 5_000
const WORKTREE_SETUP_WORKFLOW_ID = 'adea-actions.worktree-setup'

export type ActionRepo = Readonly<{
  id: string
  canonicalRoot: string
  rootIdentity: FileIdentityValue
}>

type ActionWorktree = Readonly<{
  id: string
  kind: 'primary' | 'managed' | 'external'
  projectId: string
  repoId: string
  canonicalRoot: string
  rootIdentity: FileIdentityValue
}>

export type ActionTarget = Readonly<{
  scope: DevScope
  worktree: ActionWorktree
  repo: ActionRepo
}>

type ApprovalRecord = Readonly<{
  id: string
  scope: DevScope
  repoId: string
  canonicalRepoRoot: string
  repoRootIdentity: FileIdentityValue
  subject: 'action' | 'worktree_setup'
  /** The action id; `worktree_setup` for the setup hook. */
  subjectId: string
  digest: string
  approvedAt: string
}>

type OverrideRecord = Readonly<{
  scope: DevScope
  projectId: string
  overrides: ProjectActionsOverrides
}>

export type ReadManifest =
  | Readonly<{ state: 'absent' }>
  | Readonly<{ state: 'invalid'; problems: readonly ProjectActionProblem[] }>
  | Readonly<{ state: 'valid'; manifest: ProjectActionsManifest; digest: string }>

const DEFAULT_OVERRIDES: ProjectActionsOverrides = {
  defaultActionIds: [],
  disabledActionIds: [],
  worktreeSetup: 'repository',
}

/**
 * Reads `.adea/actions.json` from a checkout without following links: `.adea` must be a real
 * folder and the manifest a regular file no larger than 64 KiB, opened with `O_NOFOLLOW` and
 * proven to be the file that was checked.
 */
function readProjectActionsManifest(checkoutRoot: string): ReadManifest {
  const folder = path.join(checkoutRoot, '.adea')
  const folderStat = lstatSync(folder, { throwIfNoEntry: false })
  if (!folderStat) return { state: 'absent' }
  if (folderStat.isSymbolicLink() || !folderStat.isDirectory())
    return invalid('.adea', 'must be a folder in the checkout, not a link')
  const file = path.join(checkoutRoot, PROJECT_ACTIONS_MANIFEST_PATH)
  const fileStat = lstatSync(file, { throwIfNoEntry: false })
  if (!fileStat) return { state: 'absent' }
  if (fileStat.isSymbolicLink() || !fileStat.isFile())
    return invalid('', 'must be a regular file, not a link')
  if (fileStat.size > PROJECT_ACTIONS_MANIFEST_MAX_BYTES)
    return invalid('', 'is larger than 64 KiB')
  const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0)
  let handle: number
  try {
    handle = openSync(file, flags)
  } catch {
    return invalid('', 'could not be read')
  }
  try {
    const opened = fstatSync(handle)
    if (!opened.isFile() || opened.ino !== fileStat.ino || opened.dev !== fileStat.dev)
      return invalid('', 'changed while it was read')
    const buffer = Buffer.alloc(Math.min(opened.size, PROJECT_ACTIONS_MANIFEST_MAX_BYTES) + 1)
    const read = readSync(handle, buffer, 0, buffer.length, 0)
    if (read > PROJECT_ACTIONS_MANIFEST_MAX_BYTES) return invalid('', 'is larger than 64 KiB')
    const parsed = parseProjectActionsManifest(buffer.subarray(0, read).toString('utf8'))
    return parsed.ok
      ? { state: 'valid', manifest: parsed.manifest, digest: parsed.digest }
      : { state: 'invalid', problems: parsed.problems }
  } finally {
    closeSync(handle)
  }
}

function invalid(at: string, message: string): ReadManifest {
  return { state: 'invalid', problems: [{ path: at, message }] }
}

/** The bootstrap workflow a manifest's worktree setup stands for; its digest is what is approved. */
export function worktreeSetupWorkflow(
  manifest: ProjectActionsManifest
): BootstrapWorkflow | undefined {
  if (!manifest.worktreeSetup || manifest.worktreeSetup.length === 0) return undefined
  const byId = new Map(manifest.actions.map((action) => [action.id, action]))
  return {
    id: WORKTREE_SETUP_WORKFLOW_ID,
    version: manifest.version,
    steps: manifest.worktreeSetup.map((id) => {
      const action = byId.get(id)!
      return {
        id: action.id,
        argv: action.argv,
        ...(action.cwd ? { cwd: action.cwd } : {}),
        ...(action.envKeys.length > 0 ? { envAllowlistKeys: action.envKeys } : {}),
        timeoutMs: (action.timeoutSeconds ?? PROJECT_ACTION_DEFAULT_TIMEOUT_SECONDS) * 1000,
      }
    }),
  }
}

/** Pure resolution of one manifest against approvals and overrides (exported for tests). */
export function resolveProjectActions(input: {
  manifest: ProjectActionsManifest
  overrides: ProjectActionsOverrides
  approval: (
    subject: ApprovalRecord['subject'],
    id: string,
    digest: string
  ) => ProjectActionApprovalState
}): Pick<ProjectActionSet, 'actions' | 'worktreeSetup'> {
  const { manifest, overrides } = input
  const overrideDefault = new Map<ProjectActionKind, string>()
  for (const id of overrides.defaultActionIds) {
    const action = manifest.actions.find((candidate) => candidate.id === id)
    // An override naming an action the manifest no longer has is ignored, never an error.
    if (action && !overrideDefault.has(action.kind)) overrideDefault.set(action.kind, id)
  }
  const disabled = new Set(overrides.disabledActionIds)
  const actions: ProjectAction[] = manifest.actions.map((action) => {
    const digest = actionDigest(action)
    const defaultId = overrideDefault.get(action.kind) ?? manifest.defaults[action.kind]
    return {
      id: action.id,
      label: action.label,
      kind: action.kind,
      argv: [...action.argv],
      cwd: action.cwd,
      envKeys: [...action.envKeys],
      ...(action.timeoutSeconds !== undefined ? { timeoutSeconds: action.timeoutSeconds } : {}),
      digest,
      approval: input.approval('action', action.id, digest),
      isDefault: defaultId === action.id,
      disabled: disabled.has(action.id),
    }
  })
  const workflow = worktreeSetupWorkflow(manifest)
  if (!workflow) return { actions }
  const digest = workflowDigest(workflow)
  const approval = input.approval('worktree_setup', 'worktree_setup', digest)
  return {
    actions,
    worktreeSetup: {
      actionIds: workflow.steps.map((step) => step.id),
      digest,
      approval,
      enabled:
        approval === 'approved' &&
        overrides.worktreeSetup !== 'off' &&
        !workflow.steps.some((step) => disabled.has(step.id)),
    },
  }
}

type RunEntry = {
  run: ProjectActionRun
  scope: DevScope
  log: string
  outputBytes: number
  kill?: () => void
  /** Settles once the program and what it started are gone. */
  ended?: Promise<void>
}

export type ProjectActionsHost = ReturnType<typeof createProjectActionsHost>

export function createProjectActionsHost(options: {
  dataDir: string
  clock?: () => Date
  randomId?: () => string
  /** Test seam: spawn a step. Production spawns argv in its own process group. */
  spawn?: typeof Bun.spawn
  platform?: NodeJS.Platform
}) {
  const clock = options.clock ?? (() => new Date())
  const randomId = options.randomId ?? randomUUID
  const spawn = options.spawn ?? Bun.spawn
  const platform = options.platform ?? process.platform
  const approvals = createDurableJsonStore<ApprovalRecord>({
    file: path.join(options.dataDir, 'dev-runtime', 'project-actions', 'approvals.json'),
    schemaVersion: 1,
    label: 'project action approvals',
  })
  const overridesStore = createDurableJsonStore<OverrideRecord>({
    file: path.join(options.dataDir, 'dev-runtime', 'project-actions', 'overrides.json'),
    schemaVersion: 1,
    label: 'project action overrides',
  })
  const runs = new Map<string, RunEntry>()

  function sameRepo(record: ApprovalRecord, scope: DevScope, repo: ActionRepo): boolean {
    return (
      sameScope(record.scope, scope) &&
      record.repoId === repo.id &&
      record.canonicalRepoRoot === repo.canonicalRoot &&
      sameIdentity(record.repoRootIdentity, repo.rootIdentity)
    )
  }

  function approvalStateFor(scope: DevScope, repo: ActionRepo) {
    const records = approvals.load().records
    return (subject: ApprovalRecord['subject'], id: string, digest: string) => {
      const mine = records.filter(
        (record) =>
          sameScope(record.scope, scope) &&
          record.repoId === repo.id &&
          record.subject === subject &&
          record.subjectId === id
      )
      if (mine.some((record) => record.digest === digest && sameRepo(record, scope, repo)))
        return 'approved' as const
      return mine.length > 0 ? ('changed' as const) : ('required' as const)
    }
  }

  function overridesFor(scope: DevScope, projectId: string): ProjectActionsOverrides {
    return (
      overridesStore
        .load()
        .records.find((record) => sameScope(record.scope, scope) && record.projectId === projectId)
        ?.overrides ?? DEFAULT_OVERRIDES
    )
  }

  function proveCheckout(target: ActionTarget): string {
    let canonical: string
    try {
      canonical = realpathSync(target.worktree.canonicalRoot)
    } catch {
      throw devError('not_found', 'the worktree folder is missing')
    }
    const fresh = directoryIdentity(canonical)
    if (
      canonical !== target.worktree.canonicalRoot ||
      !sameIdentity(fresh.identity, target.worktree.rootIdentity)
    )
      throw devError('identity_mismatch', 'the worktree folder was replaced')
    return canonical
  }

  function list(target: ActionTarget): ProjectActionSet {
    const root = proveCheckout(target)
    const overrides = overridesFor(target.scope, target.worktree.projectId)
    const base = {
      worktreeId: target.worktree.id,
      projectId: target.worktree.projectId,
      repoId: target.repo.id,
      overrides,
    }
    const read = readProjectActionsManifest(root)
    if (read.state === 'absent') return { ...base, manifest: { state: 'absent' }, actions: [] }
    if (read.state === 'invalid')
      return { ...base, manifest: { state: 'invalid', problems: read.problems }, actions: [] }
    const resolved = resolveProjectActions({
      manifest: read.manifest,
      overrides,
      approval: approvalStateFor(target.scope, target.repo),
    })
    return {
      ...base,
      manifest: { state: 'valid', version: 1, digest: read.digest },
      ...resolved,
    }
  }

  function approve(
    target: ActionTarget,
    input: Readonly<{
      manifestDigest: string
      actionIds: readonly string[]
      worktreeSetup?: boolean
    }>
  ): ProjectActionSet {
    const root = proveCheckout(target)
    const read = readProjectActionsManifest(root)
    if (read.state !== 'valid')
      throw devError('invalid_state', 'the repository has no valid .adea/actions.json')
    // The owner approved what the preview showed: a manifest that moved since is re-read first.
    if (read.digest !== input.manifestDigest)
      throw devError(
        'stale_version',
        'the actions changed since they were shown; review them again'
      )
    const byId = new Map(read.manifest.actions.map((action) => [action.id, action]))
    for (const id of input.actionIds)
      if (!byId.has(id)) throw devError('not_found', `the repository declares no action ${id}`)
    const workflow = input.worktreeSetup ? worktreeSetupWorkflow(read.manifest) : undefined
    if (input.worktreeSetup && !workflow)
      throw devError('not_found', 'the repository declares no worktree setup')
    const approvedAt = nowIso(clock)
    const fresh: ApprovalRecord[] = []
    const base = {
      scope: { ...target.scope },
      repoId: target.repo.id,
      canonicalRepoRoot: target.repo.canonicalRoot,
      repoRootIdentity: target.repo.rootIdentity,
      approvedAt,
    }
    for (const id of new Set(input.actionIds))
      fresh.push({
        ...base,
        id: randomId(),
        subject: 'action',
        subjectId: id,
        digest: actionDigest(byId.get(id)!),
      })
    if (workflow)
      fresh.push({
        ...base,
        id: randomId(),
        subject: 'worktree_setup',
        subjectId: 'worktree_setup',
        digest: workflowDigest(workflow),
      })
    const kept = approvals
      .load()
      .records.filter(
        (record) =>
          !fresh.some(
            (next) =>
              sameScope(record.scope, next.scope) &&
              record.repoId === next.repoId &&
              record.subject === next.subject &&
              record.subjectId === next.subjectId &&
              (record.digest === next.digest || !sameRepo(record, target.scope, target.repo))
          )
      )
    // Newest first per subject, bounded.
    const next = [...fresh, ...kept]
    const counts = new Map<string, number>()
    const bounded = next.filter((record) => {
      const key = `${record.repoId}\u0000${record.subject}\u0000${record.subjectId}`
      const count = (counts.get(key) ?? 0) + 1
      counts.set(key, count)
      return count <= DIGESTS_KEPT_PER_ACTION
    })
    approvals.save(bounded)
    return list(target)
  }

  function configure(target: ActionTarget, overrides: ProjectActionsOverrides): ProjectActionSet {
    const idPattern = /^[a-z0-9][a-z0-9-]{0,63}$/
    for (const id of [...overrides.defaultActionIds, ...overrides.disabledActionIds])
      if (!idPattern.test(id)) throw devError('invalid_state', `not an action id: ${id}`)
    const records = overridesStore
      .load()
      .records.filter(
        (record) =>
          !(sameScope(record.scope, target.scope) && record.projectId === target.worktree.projectId)
      )
    overridesStore.save([
      ...records,
      {
        scope: { ...target.scope },
        projectId: target.worktree.projectId,
        overrides: {
          defaultActionIds: [...new Set(overrides.defaultActionIds)],
          disabledActionIds: [...new Set(overrides.disabledActionIds)],
          worktreeSetup: overrides.worktreeSetup,
        },
      },
    ])
    return list(target)
  }

  function snapshot(entry: RunEntry): ProjectActionRun {
    return { ...entry.run, log: entry.log }
  }

  function retain(worktreeId: string): void {
    const finished = [...runs.values()]
      .filter((entry) => entry.run.worktreeId === worktreeId && entry.run.state !== 'running')
      .toSorted((a, b) => b.run.startedAt.localeCompare(a.run.startedAt))
    for (const entry of finished.slice(RUNS_KEPT_PER_WORKTREE)) runs.delete(entry.run.id)
  }

  /** The folder and program a run uses, re-proven inside the checkout after following links. */
  function resolveLaunch(root: string, action: ManifestAction): { cwd: string; argv: string[] } {
    const inside = (candidate: string) =>
      candidate === root || candidate.startsWith(root.endsWith(path.sep) ? root : root + path.sep)
    let cwd: string
    try {
      cwd = realpathSync(action.cwd ? path.resolve(root, action.cwd) : root)
    } catch {
      throw devError('not_found', `the action's folder ${action.cwd} does not exist`)
    }
    if (!inside(cwd) || !lstatSync(cwd).isDirectory())
      throw devError('path_escape', `the action's folder ${action.cwd} leaves the checkout`)
    const argv = [...action.argv]
    const program = argv[0]!
    if (program.includes('/') || program.includes('\\')) {
      let resolved: string
      try {
        resolved = realpathSync(path.resolve(cwd, program))
      } catch {
        throw devError('not_found', `the action's program ${program} does not exist`)
      }
      if (!inside(resolved))
        throw devError('path_escape', `the action's program ${program} leaves the checkout`)
      argv[0] = resolved
    }
    return { cwd, argv }
  }

  async function run(
    target: ActionTarget,
    input: Readonly<{ actionId: string; actionDigest: string }>
  ): Promise<ProjectActionRun> {
    const set = list(target)
    if (set.manifest.state !== 'valid')
      throw devError('invalid_state', 'the repository has no valid .adea/actions.json')
    const resolved = set.actions.find((action) => action.id === input.actionId)
    if (!resolved)
      throw devError('not_found', `the repository declares no action ${input.actionId}`)
    if (resolved.digest !== input.actionDigest)
      throw devError('stale_version', 'the action changed since it was shown; review it again')
    if (resolved.disabled)
      throw devError('invalid_state', 'the action is turned off for this project on this machine')
    if (resolved.approval !== 'approved')
      throw devError(
        'bootstrap_denied',
        resolved.approval === 'changed'
          ? 'the action changed since it was approved; approve it again'
          : 'approve the action before it runs'
      )
    // Defence in depth: the grammar already refused these, and the runner checks again.
    const argvRefusal = argvProblem(resolved.argv)
    if (argvRefusal) throw devError('bootstrap_denied', argvRefusal)
    for (const entry of runs.values())
      if (
        entry.run.worktreeId === target.worktree.id &&
        entry.run.actionId === resolved.id &&
        entry.run.state === 'running'
      )
        throw devError('invalid_state', `${resolved.label} is already running in this worktree`)
    if ([...runs.values()].filter((entry) => entry.run.state === 'running').length >= MAX_RUNNING)
      throw devError('limit_exceeded', `at most ${MAX_RUNNING} actions run at once`, true)
    const root = proveCheckout(target)
    if (target.worktree.kind !== 'primary' && !(await proveWorktreeRegistration(root)))
      throw devError('gitdir_unproven', 'the worktree registration could not be proven')
    const launch = resolveLaunch(root, resolved)
    const timeoutSeconds =
      resolved.timeoutSeconds ??
      (resolved.kind === 'dev' ? undefined : PROJECT_ACTION_DEFAULT_TIMEOUT_SECONDS)

    let proc: ReturnType<typeof Bun.spawn>
    try {
      proc = spawn(launch.argv, {
        cwd: launch.cwd,
        env: stepEnv(resolved.envKeys),
        stdin: 'ignore',
        stdout: 'pipe',
        stderr: 'pipe',
        // Its own process group, so cancel stops what it started too (POSIX).
        ...(platform === 'win32' ? {} : { detached: true }),
      } as Parameters<typeof Bun.spawn>[1])
    } catch (error) {
      throw devError(
        'spawn_failed',
        `could not start ${resolved.label}: ${(error as Error).message}`
      )
    }
    const entry: RunEntry = {
      scope: target.scope,
      log: '',
      outputBytes: 0,
      run: {
        id: randomId(),
        worktreeId: target.worktree.id,
        actionId: resolved.id,
        actionDigest: resolved.digest,
        label: resolved.label,
        kind: resolved.kind,
        state: 'running',
        startedAt: nowIso(clock),
        truncated: false,
        log: '',
      },
    }
    runs.set(entry.run.id, entry)

    let stopReason: 'cancelled' | 'timeout' | 'output_cap' | undefined
    let killTimer: ReturnType<typeof setTimeout> | undefined
    const signalGroup = (signal: NodeJS.Signals) => {
      try {
        if (platform !== 'win32' && proc.pid) signalHostProcess(-proc.pid, signal)
        else proc.kill(signal)
      } catch {
        // Already exited.
      }
    }
    const stop = (reason: NonNullable<typeof stopReason>) => {
      if (stopReason) return
      stopReason = reason
      signalGroup('SIGTERM')
      killTimer = setTimeout(() => signalGroup('SIGKILL'), KILL_GRACE_MS)
      killTimer.unref?.()
    }
    entry.kill = () => stop('cancelled')
    const timer =
      timeoutSeconds !== undefined
        ? setTimeout(() => stop('timeout'), timeoutSeconds * 1000)
        : undefined
    timer?.unref?.()

    const decoder = new TextDecoder('utf-8', { fatal: false })
    const append = (text: string) => {
      const next = entry.log + text
      if (next.length > PROJECT_ACTION_LOG_TAIL_MAX) {
        entry.log = next.slice(next.length - PROJECT_ACTION_LOG_TAIL_MAX)
        entry.run = { ...entry.run, truncated: true }
      } else entry.log = next
    }
    const drain = async (stream: ReadableStream<Uint8Array> | number | undefined | null) => {
      if (!stream || typeof stream === 'number') return
      const reader = stream.getReader()
      for (;;) {
        const { done, value } = await reader.read()
        if (done) return
        if (!value) continue
        entry.outputBytes += value.byteLength
        if (resolved.kind !== 'dev' && entry.outputBytes > PROJECT_ACTION_OUTPUT_CAP_BYTES) {
          stop('output_cap')
          continue
        }
        append(decoder.decode(value, { stream: true }))
      }
    }
    entry.ended = (async () => {
      let exitCode: number | null = null
      const drained = Promise.all([drain(proc.stdout), drain(proc.stderr)]).catch(() => undefined)
      try {
        exitCode = await proc.exited
      } catch {
        exitCode = null
      } finally {
        if (timer) clearTimeout(timer)
        if (killTimer) clearTimeout(killTimer)
        // Whatever the action left running in its group goes with it, so no child outlives the
        // run it belongs to (and none keeps the output pipes open).
        if (platform !== 'win32') signalGroup('SIGKILL')
      }
      await Promise.race([drained, Bun.sleep(2_000)])
      const failure =
        stopReason === 'timeout'
          ? `stopped after ${timeoutSeconds} seconds`
          : stopReason === 'output_cap'
            ? 'stopped: printed more than 10 MiB'
            : stopReason === 'cancelled'
              ? undefined
              : exitCode !== 0
                ? `exited with ${exitCode ?? 'a signal'}`
                : undefined
      entry.run = {
        ...entry.run,
        state: stopReason === 'cancelled' ? 'cancelled' : failure ? 'failed' : 'completed',
        ...(typeof exitCode === 'number' ? { exitCode } : {}),
        endedAt: nowIso(clock),
        ...(failure ? { failure } : {}),
      }
      entry.kill = undefined
      retain(entry.run.worktreeId)
    })()
    return snapshot(entry)
  }

  function cancel(target: ActionTarget, runId: string): ProjectActionRun {
    const entry = runs.get(runId)
    if (
      !entry ||
      entry.run.worktreeId !== target.worktree.id ||
      !sameScope(entry.scope, target.scope)
    )
      throw devError('not_found', 'no such run in this worktree')
    entry.kill?.()
    return snapshot(entry)
  }

  function listRuns(target: ActionTarget): ProjectActionRun[] {
    return [...runs.values()]
      .filter(
        (entry) =>
          entry.run.worktreeId === target.worktree.id && sameScope(entry.scope, target.scope)
      )
      .toSorted((a, b) => b.run.startedAt.localeCompare(a.run.startedAt))
      .slice(0, RUNS_KEPT_PER_WORKTREE)
      .map(snapshot)
  }

  /**
   * The worktree setup to run in a worktree Adea just created, read from that worktree's own
   * checkout (the base it was made from), or `undefined` when there is none, it is turned off,
   * or the owner has not approved this exact setup for this repository.
   */
  function resolveWorktreeSetup(input: {
    scope: DevScope
    projectId: string
    repo: ActionRepo
    worktreeRoot: string
  }): { workflow: BootstrapWorkflow; approval: BootstrapApproval } | undefined {
    const read = readProjectActionsManifest(input.worktreeRoot)
    if (read.state !== 'valid') return undefined
    const resolved = resolveProjectActions({
      manifest: read.manifest,
      overrides: overridesFor(input.scope, input.projectId),
      approval: approvalStateFor(input.scope, input.repo),
    })
    const workflow = worktreeSetupWorkflow(read.manifest)
    if (!workflow || !resolved.worktreeSetup?.enabled) return undefined
    const digest = workflowDigest(workflow)
    const record = approvals
      .load()
      .records.find(
        (candidate) =>
          candidate.subject === 'worktree_setup' &&
          candidate.digest === digest &&
          sameRepo(candidate, input.scope, input.repo)
      )
    if (!record) return undefined
    return {
      workflow,
      approval: {
        method: 'owner_setting',
        reference: `project-actions:${record.id}`,
        approvedAt: record.approvedAt,
        canonicalRepoRoot: input.repo.canonicalRoot,
        workflowDigest: digest,
        workflowVersion: workflow.version,
        scope: input.scope,
      },
    }
  }

  /** The runs still going in a worktree, whoever started them. */
  const runningIn = (worktreeId: string) =>
    [...runs.values()].filter(
      (entry) => entry.run.worktreeId === worktreeId && entry.run.state === 'running'
    )

  /** Stops every run in a worktree and waits for them to end. */
  async function stopIn(worktreeId: string): Promise<void> {
    const going = runningIn(worktreeId)
    for (const entry of going) entry.kill?.()
    await Promise.all(going.map((entry) => entry.ended))
  }

  /** Stops every run still going (host shutdown) and settles once they ended. */
  async function dispose(): Promise<void> {
    const going = [...runs.values()].filter((entry) => entry.run.state === 'running')
    for (const entry of going) entry.kill?.()
    await Promise.all(going.map((entry) => entry.ended))
  }

  return Object.freeze({
    list,
    approve,
    configure,
    run,
    cancel,
    runs: listRuns,
    running: (worktreeId: string) => runningIn(worktreeId).length,
    stopIn,
    resolveWorktreeSetup,
    dispose,
  })
}
