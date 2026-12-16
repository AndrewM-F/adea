// Repository-defined project actions (`dev.action.*`, adea#396). A repository declares labelled
// setup, dev, build, test and cleanup actions in its versioned `.adea/actions.json`; the host
// validates the manifest, binds owner approval to each action's digest and the repository's
// identity, and runs approved actions as argv in a worktree. These are the wire shapes; the
// manifest grammar and every refusal live in the desktop host.
import {
  exactKeys,
  fail,
  integerValue,
  literal,
  record,
  sha256Pattern,
  stringValue,
  timestamp,
} from './dev-runtime-validation-internal'

/** Where a repository keeps its actions, relative to the checkout's root. */
export const PROJECT_ACTIONS_MANIFEST_PATH = '.adea/actions.json'
export const PROJECT_ACTIONS_MAX = 32
export const PROJECT_ACTION_PROBLEMS_MAX = 50
/** The tail of a run's output the host keeps and returns. */
export const PROJECT_ACTION_LOG_TAIL_MAX = 64 * 1024

export const projectActionKinds = ['setup', 'dev', 'build', 'test', 'cleanup'] as const
export type ProjectActionKind = (typeof projectActionKinds)[number]

/** `required`: never approved here. `changed`: approved once, but the action (or the repository it
 *  was approved for) is not the one approved, so it needs approval again. */
export const projectActionApprovalStates = ['approved', 'required', 'changed'] as const
export type ProjectActionApprovalState = (typeof projectActionApprovalStates)[number]

export type ProjectAction = Readonly<{
  id: string
  label: string
  kind: ProjectActionKind
  argv: readonly string[]
  /** Worktree-relative folder; empty is the worktree's root. */
  cwd: string
  /** Names of environment variables passed through from this machine; never values. */
  envKeys: readonly string[]
  timeoutSeconds?: number
  digest: string
  approval: ProjectActionApprovalState
  /** The action the kind runs by default (the manifest's choice, or this machine's override). */
  isDefault: boolean
  /** Turned off for this project on this machine. */
  disabled: boolean
}>

export type ProjectActionProblem = Readonly<{ path: string; message: string }>

export type ProjectActionsManifestState =
  | Readonly<{ state: 'absent' }>
  | Readonly<{ state: 'invalid'; problems: readonly ProjectActionProblem[] }>
  | Readonly<{ state: 'valid'; version: 1; digest: string }>

export type ProjectActionsOverrides = Readonly<{
  /** One action id per kind at most. */
  defaultActionIds: readonly string[]
  disabledActionIds: readonly string[]
  /** `off` keeps the manifest's worktree setup from running on new worktrees. */
  worktreeSetup: 'repository' | 'off'
}>

export type ProjectActionsWorktreeSetup = Readonly<{
  actionIds: readonly string[]
  digest: string
  approval: ProjectActionApprovalState
  /** Runs on the next new worktree: approved and not turned off. */
  enabled: boolean
}>

export type ProjectActionSet = Readonly<{
  worktreeId: string
  projectId: string
  repoId: string
  manifest: ProjectActionsManifestState
  actions: readonly ProjectAction[]
  worktreeSetup?: ProjectActionsWorktreeSetup
  overrides: ProjectActionsOverrides
}>

export const projectActionRunStates = ['running', 'completed', 'failed', 'cancelled'] as const
export type ProjectActionRunState = (typeof projectActionRunStates)[number]

export type ProjectActionRun = Readonly<{
  id: string
  worktreeId: string
  actionId: string
  actionDigest: string
  label: string
  kind: ProjectActionKind
  state: ProjectActionRunState
  exitCode?: number
  startedAt: string
  endedAt?: string
  /** Output went over the cap: earlier output was dropped (dev) or the run was stopped. */
  truncated: boolean
  /** The last output, at most `PROJECT_ACTION_LOG_TAIL_MAX` characters. */
  log: string
  failure?: string
}>

function sha256(value: unknown, path: string): string {
  const text = stringValue(value, path, 64, 64)
  if (!sha256Pattern.test(text)) fail(path, 'expected sha256')
  return text
}

function stringList(value: unknown, path: string, max: number, itemMax: number): string[] {
  if (!Array.isArray(value) || value.length > max) fail(path, `expected at most ${max} strings`)
  return value.map((item, index) => stringValue(item, `${path}[${index}]`, 1, itemMax))
}

function approvalState(value: unknown, path: string) {
  return literal(value, projectActionApprovalStates, path) as ProjectActionApprovalState
}

function decodeAction(value: unknown, path: string): ProjectAction {
  const item = record(value, path)
  exactKeys(
    item,
    [
      'id',
      'label',
      'kind',
      'argv',
      'cwd',
      'envKeys',
      'digest',
      'approval',
      'isDefault',
      'disabled',
    ],
    ['timeoutSeconds'],
    path
  )
  stringValue(item.id, `${path}.id`, 1, 64)
  stringValue(item.label, `${path}.label`, 1, 80)
  literal(item.kind, projectActionKinds, `${path}.kind`)
  const argv = stringList(item.argv, `${path}.argv`, 64, 4096)
  if (argv.length === 0) fail(`${path}.argv`, 'expected at least one entry')
  stringValue(item.cwd, `${path}.cwd`, 0, 512)
  stringList(item.envKeys, `${path}.envKeys`, 32, 128)
  if (item.timeoutSeconds !== undefined)
    integerValue(item.timeoutSeconds, `${path}.timeoutSeconds`, 1, 86_400)
  sha256(item.digest, `${path}.digest`)
  approvalState(item.approval, `${path}.approval`)
  if (typeof item.isDefault !== 'boolean') fail(`${path}.isDefault`, 'expected boolean')
  if (typeof item.disabled !== 'boolean') fail(`${path}.disabled`, 'expected boolean')
  return value as ProjectAction
}

function decodeManifestState(value: unknown, path: string): ProjectActionsManifestState {
  const item = record(value, path)
  literal(item.state, ['absent', 'invalid', 'valid'], `${path}.state`)
  if (item.state === 'absent') exactKeys(item, ['state'], [], path)
  else if (item.state === 'valid') {
    exactKeys(item, ['state', 'version', 'digest'], [], path)
    literal(item.version, [1], `${path}.version`)
    sha256(item.digest, `${path}.digest`)
  } else {
    exactKeys(item, ['state', 'problems'], [], path)
    if (!Array.isArray(item.problems) || item.problems.length > PROJECT_ACTION_PROBLEMS_MAX)
      fail(`${path}.problems`, `expected at most ${PROJECT_ACTION_PROBLEMS_MAX} problems`)
    item.problems.forEach((problem, index) => {
      const entry = record(problem, `${path}.problems[${index}]`)
      exactKeys(entry, ['path', 'message'], [], `${path}.problems[${index}]`)
      stringValue(entry.path, `${path}.problems[${index}].path`, 0, 256)
      stringValue(entry.message, `${path}.problems[${index}].message`, 1, 512)
    })
  }
  return value as ProjectActionsManifestState
}

/** Strict decoder for the `dev.action.list`, `approve` and `configure` replies. */
export function decodeProjectActionSet(value: unknown, path = 'reply.value'): ProjectActionSet {
  const item = record(value, path)
  exactKeys(
    item,
    ['worktreeId', 'projectId', 'repoId', 'manifest', 'actions', 'overrides'],
    ['worktreeSetup'],
    path
  )
  stringValue(item.worktreeId, `${path}.worktreeId`, 1, 256)
  stringValue(item.projectId, `${path}.projectId`, 1, 256)
  stringValue(item.repoId, `${path}.repoId`, 1, 256)
  decodeManifestState(item.manifest, `${path}.manifest`)
  if (!Array.isArray(item.actions) || item.actions.length > PROJECT_ACTIONS_MAX)
    fail(`${path}.actions`, `expected at most ${PROJECT_ACTIONS_MAX} actions`)
  item.actions.forEach((action, index) => decodeAction(action, `${path}.actions[${index}]`))
  if (item.worktreeSetup !== undefined) {
    const setup = record(item.worktreeSetup, `${path}.worktreeSetup`)
    exactKeys(setup, ['actionIds', 'digest', 'approval', 'enabled'], [], `${path}.worktreeSetup`)
    stringList(setup.actionIds, `${path}.worktreeSetup.actionIds`, PROJECT_ACTIONS_MAX, 64)
    sha256(setup.digest, `${path}.worktreeSetup.digest`)
    approvalState(setup.approval, `${path}.worktreeSetup.approval`)
    if (typeof setup.enabled !== 'boolean')
      fail(`${path}.worktreeSetup.enabled`, 'expected boolean')
  }
  const overrides = record(item.overrides, `${path}.overrides`)
  exactKeys(
    overrides,
    ['defaultActionIds', 'disabledActionIds', 'worktreeSetup'],
    [],
    `${path}.overrides`
  )
  stringList(overrides.defaultActionIds, `${path}.overrides.defaultActionIds`, 5, 64)
  stringList(
    overrides.disabledActionIds,
    `${path}.overrides.disabledActionIds`,
    PROJECT_ACTIONS_MAX,
    64
  )
  literal(overrides.worktreeSetup, ['repository', 'off'], `${path}.overrides.worktreeSetup`)
  return value as ProjectActionSet
}

/** Strict decoder for one `dev.action.run`/`cancel` reply, or one `dev.action.runs` item. */
export function decodeProjectActionRun(value: unknown, path = 'reply.value'): ProjectActionRun {
  const item = record(value, path)
  exactKeys(
    item,
    [
      'id',
      'worktreeId',
      'actionId',
      'actionDigest',
      'label',
      'kind',
      'state',
      'startedAt',
      'truncated',
      'log',
    ],
    ['exitCode', 'endedAt', 'failure'],
    path
  )
  stringValue(item.id, `${path}.id`, 1, 256)
  stringValue(item.worktreeId, `${path}.worktreeId`, 1, 256)
  stringValue(item.actionId, `${path}.actionId`, 1, 64)
  sha256(item.actionDigest, `${path}.actionDigest`)
  stringValue(item.label, `${path}.label`, 1, 80)
  literal(item.kind, projectActionKinds, `${path}.kind`)
  literal(item.state, projectActionRunStates, `${path}.state`)
  if (item.exitCode !== undefined)
    integerValue(item.exitCode, `${path}.exitCode`, -2_147_483_648, 4_294_967_295)
  timestamp(item.startedAt, `${path}.startedAt`)
  if (item.endedAt !== undefined) timestamp(item.endedAt, `${path}.endedAt`)
  if (typeof item.truncated !== 'boolean') fail(`${path}.truncated`, 'expected boolean')
  stringValue(item.log, `${path}.log`, 0, PROJECT_ACTION_LOG_TAIL_MAX)
  if (item.failure !== undefined) stringValue(item.failure, `${path}.failure`, 1, 512)
  return value as ProjectActionRun
}

/** Strict decoder for the `dev.action.runs` reply: newest first, at most 20. */
export function decodeProjectActionRuns(value: unknown, path = 'reply.value'): ProjectActionRun[] {
  if (!Array.isArray(value) || value.length > 20) fail(path, 'expected at most 20 runs')
  return value.map((item, index) => decodeProjectActionRun(item, `${path}[${index}]`))
}
