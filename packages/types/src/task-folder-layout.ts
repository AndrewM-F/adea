// Coordinated multi-repository task folders (adea#401): the layout plan. A task folder holds one
// worktree per member repository under a predictable, root-relative layout that keeps the
// repositories' own hierarchy (`apps/web`, `packages/ui`) where it is useful. The plan is pure and
// portable: the same input gives the same layout on POSIX and Windows, and every name a member
// could take is checked against both, so a task folder planned on one machine is valid on any.
//
// Refused: a task or member path that is empty, absolute, drive-rooted, uses `\`, `.` or `..`,
// names `.git`/`.adea`, a Windows device name (CON, NUL, COM1…) or a character Windows forbids,
// ends with a dot or space, or is too long; two members whose paths match ignoring case (macOS
// and Windows folders are case-insensitive) or where one lies inside another (a nested
// repository); the same repository twice; members on different hosts (the MVP materializes on
// one authorized host and never copies or syncs across machines); and a branch name git refuses.
// Orca's task-folder layout plan is the design reference; no code is taken from it.
import {
  exactKeys,
  fail,
  gitShaPattern,
  integerValue,
  literal,
  record,
  sha256Pattern,
  stringValue,
  timestamp,
} from './dev-runtime-validation-internal'

export const TASK_FOLDER_MEMBERS_MAX = 16
const SEGMENT_MAX = 64
const PATH_DEPTH_MAX = 4
const PATH_MAX = 200

export type TaskFolderMemberInput = Readonly<{
  repoId: string
  /** The host the repository's checkout is on. */
  hostId: string
  /** The repository's own name, used when it has no path in the project. */
  name: string
  /** The repository's place in the project, `/`-separated (`packages/ui`), if it has one. */
  projectPath?: string
  baseRef: string
}>

export type TaskFolderProblemCode =
  | 'invalid_task_name'
  | 'no_members'
  | 'too_many_members'
  | 'duplicate_repo'
  | 'cross_host'
  | 'invalid_path'
  | 'path_collision'
  | 'nested_member'
  | 'invalid_ref'

export type TaskFolderProblem = Readonly<{
  code: TaskFolderProblemCode
  message: string
  /** The member the problem is about, by input index. */
  member?: number
}>

export type TaskFolderPlanMember = Readonly<{
  repoId: string
  /** Where the member's worktree goes, relative to the task folder, `/`-separated. */
  relativePath: string
  baseRef: string
  branchName: string
}>

export type TaskFolderLayout =
  | Readonly<{
      ok: true
      taskSlug: string
      hostId: string
      members: readonly TaskFolderPlanMember[]
    }>
  | Readonly<{ ok: false; problems: readonly TaskFolderProblem[] }>

const WINDOWS_DEVICE = /^(?:con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])(?:\..*)?$/i
const WINDOWS_FORBIDDEN = /["*:<>?|]/
const RESERVED_SEGMENTS = new Set(['.git', '.adea'])

function hasControl(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index)
    if (code < 0x20 || code === 0x7f) return true
  }
  return false
}

/** Why one folder name cannot be used on every platform, or `undefined`. */
export function segmentProblem(segment: string): string | undefined {
  if (segment === '' || segment === '.' || segment === '..') return 'has an empty, . or .. part'
  if (segment.length > SEGMENT_MAX) return `has a part longer than ${SEGMENT_MAX} characters`
  if (hasControl(segment)) return 'contains a control character'
  if (WINDOWS_FORBIDDEN.test(segment)) return 'contains a character Windows does not allow'
  if (WINDOWS_DEVICE.test(segment)) return `uses ${segment}, a name Windows reserves`
  if (/[. ]$/.test(segment)) return 'has a part ending in a dot or a space'
  if (RESERVED_SEGMENTS.has(segment.toLowerCase())) return `uses ${segment}, which ADEA reserves`
  return undefined
}

/** Why a task-relative path cannot be used, or `undefined`. */
export function relativeLayoutProblem(value: string): string | undefined {
  if (value.includes('\\')) return 'uses a backslash; paths use /'
  if (value.startsWith('/') || /^[A-Za-z]:/.test(value) || value.startsWith('~'))
    return 'must be relative to the task folder'
  if (value.length > PATH_MAX) return `is longer than ${PATH_MAX} characters`
  const segments = value.split('/')
  if (segments.length > PATH_DEPTH_MAX) return `is more than ${PATH_DEPTH_MAX} folders deep`
  for (const segment of segments) {
    const problem = segmentProblem(segment)
    if (problem) return problem
  }
  return undefined
}

/** A task name as a folder and branch name: lowercase letters, digits and single dashes. */
export function taskSlug(name: string): string {
  return name
    .normalize('NFKD')
    .replaceAll(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replaceAll(/[^a-z0-9]+/g, '-')
    .replaceAll(/^-+|-+$/g, '')
    .slice(0, 48)
    .replace(/-+$/, '')
}

/** Git's ref-name rules (`git check-ref-format`), for a branch under `refs/heads/`. */
export function branchNameProblem(name: string): string | undefined {
  if (name.length < 1 || name.length > 200) return 'must be 1 to 200 characters'
  if (hasControl(name) || /[ ~^:?*[\\]/.test(name)) return 'contains a character git refuses'
  if (name.includes('..') || name.includes('@{') || name === '@') return 'is not a valid ref name'
  if (name.startsWith('/') || name.endsWith('/') || name.includes('//'))
    return 'has an empty path part'
  if (name.startsWith('-')) return 'must not start with -'
  for (const part of name.split('/'))
    if (part.startsWith('.') || part.endsWith('.lock')) return 'has a part git refuses'
  if (name.endsWith('.')) return 'must not end with a dot'
  return undefined
}

/** The key two paths collide on: Unicode-normalized and case-folded, as macOS and Windows do. */
function foldKey(path: string): string {
  return path.normalize('NFC').toLowerCase()
}

/** Plans a task folder; every problem is reported, never the first alone. */
export function planTaskFolderLayout(input: {
  taskName: string
  /** The task branch every member gets; `adea/<task slug>` when not given. */
  branchName?: string
  members: readonly TaskFolderMemberInput[]
}): TaskFolderLayout {
  const problems: TaskFolderProblem[] = []
  const slug = taskSlug(input.taskName)
  if (!slug)
    problems.push({
      code: 'invalid_task_name',
      message: 'The task needs a name with at least one letter or digit.',
    })
  if (input.members.length === 0)
    problems.push({ code: 'no_members', message: 'Choose at least one repository.' })
  if (input.members.length > TASK_FOLDER_MEMBERS_MAX)
    problems.push({
      code: 'too_many_members',
      message: `A task folder holds at most ${TASK_FOLDER_MEMBERS_MAX} repositories.`,
    })
  const hosts = new Set(input.members.map((member) => member.hostId))
  if (hosts.size > 1)
    problems.push({
      code: 'cross_host',
      message:
        'Every repository in a task folder must be on the same computer; ADEA does not copy or sync between machines.',
    })
  const branchName = input.branchName ?? `adea/${slug || 'task'}`
  const seenRepos = new Map<string, number>()
  const planned: { index: number; member: TaskFolderPlanMember; key: string }[] = []
  for (const [index, member] of input.members.entries()) {
    const earlier = seenRepos.get(member.repoId)
    if (earlier !== undefined) {
      problems.push({
        code: 'duplicate_repo',
        message: `The same repository is listed twice (also member ${earlier + 1}).`,
        member: index,
      })
      continue
    }
    seenRepos.set(member.repoId, index)
    const relativePath = (member.projectPath ?? '').replace(/\/+$/, '') || member.name
    const pathProblem = relativeLayoutProblem(relativePath)
    if (pathProblem) {
      problems.push({
        code: 'invalid_path',
        message: `${relativePath} ${pathProblem}.`,
        member: index,
      })
      continue
    }
    if (!member.baseRef || hasControl(member.baseRef) || member.baseRef.length > 256) {
      problems.push({ code: 'invalid_ref', message: 'The base ref is not valid.', member: index })
      continue
    }
    planned.push({
      index,
      member: { repoId: member.repoId, relativePath, baseRef: member.baseRef, branchName },
      key: foldKey(relativePath),
    })
  }
  const branchProblem = branchNameProblem(branchName)
  if (branchProblem)
    problems.push({ code: 'invalid_ref', message: `The branch ${branchName} ${branchProblem}.` })
  for (const [position, left] of planned.entries()) {
    for (const right of planned.slice(position + 1)) {
      if (left.key === right.key)
        problems.push({
          code: 'path_collision',
          message: `Members ${left.index + 1} and ${right.index + 1} would both use ${right.member.relativePath}.`,
          member: right.index,
        })
      else if (right.key.startsWith(`${left.key}/`) || left.key.startsWith(`${right.key}/`))
        problems.push({
          code: 'nested_member',
          message: `${right.member.relativePath} and ${left.member.relativePath} would be one inside the other.`,
          member: right.index,
        })
    }
  }
  if (problems.length > 0) return { ok: false, problems }
  return {
    ok: true,
    taskSlug: slug,
    hostId: input.members[0]!.hostId,
    members: planned
      .map((entry) => entry.member)
      .toSorted((a, b) =>
        a.relativePath < b.relativePath ? -1 : a.relativePath > b.relativePath ? 1 : 0
      ),
  }
}

/**
 * The project-relative paths that keep a set of checkouts' own hierarchy: each checkout's path
 * below the deepest folder they share. A single checkout, or checkouts whose only shared folder is
 * the filesystem root, keep their own folder name. `separator` is the checkouts' platform's.
 */
export function sharedHierarchyPaths(
  checkoutRoots: readonly string[],
  separator: '/' | '\\'
): readonly string[] {
  const split = checkoutRoots.map((root) =>
    root.split(separator === '\\' ? /[\\/]/ : /\//).filter((segment) => segment !== '')
  )
  const fallback = () => split.map((segments) => segments.at(-1) ?? '')
  if (split.length < 2) return fallback()
  let shared = 0
  const shortest = Math.min(...split.map((segments) => segments.length))
  while (
    shared < shortest - 1 &&
    split.every((segments) =>
      separator === '\\'
        ? segments[shared]!.toLowerCase() === split[0]![shared]!.toLowerCase()
        : segments[shared] === split[0]![shared]
    )
  )
    shared += 1
  // Only a drive or the root in common: the checkouts are unrelated, so each keeps its name.
  if (shared <= 1) return fallback()
  return split.map((segments) => segments.slice(shared).join('/'))
}

export type TaskFolderPlan = Readonly<{
  projectId: string
  taskSlug: string
  /** Where the task folder would be made on the host. */
  root: string
  members: readonly (TaskFolderPlanMember & Readonly<{ baseSha: string }>)[]
  /** sha256 over the plan, for the create that follows a reviewed preview. */
  digest: string
}>

/** Strict decoder for the `dev.taskFolder.plan` reply. */
export function decodeTaskFolderPlan(value: unknown, path = 'reply.value'): TaskFolderPlan {
  const item = record(value, path)
  exactKeys(item, ['projectId', 'taskSlug', 'root', 'members', 'digest'], [], path)
  stringValue(item.projectId, `${path}.projectId`, 1, 256)
  stringValue(item.taskSlug, `${path}.taskSlug`, 1, 48)
  stringValue(item.root, `${path}.root`, 1, 4096)
  if (!sha256Pattern.test(stringValue(item.digest, `${path}.digest`, 64, 64)))
    fail(`${path}.digest`, 'expected sha256')
  if (
    !Array.isArray(item.members) ||
    item.members.length < 1 ||
    item.members.length > TASK_FOLDER_MEMBERS_MAX
  )
    fail(`${path}.members`, `expected 1..${TASK_FOLDER_MEMBERS_MAX} members`)
  item.members.forEach((entry, index) => {
    const at = `${path}.members[${index}]`
    const member = record(entry, at)
    exactKeys(member, ['repoId', 'relativePath', 'baseRef', 'branchName', 'baseSha'], [], at)
    stringValue(member.repoId, `${at}.repoId`, 1, 256)
    const relative = stringValue(member.relativePath, `${at}.relativePath`, 1, PATH_MAX)
    if (relativeLayoutProblem(relative)) fail(`${at}.relativePath`, 'expected a task-relative path')
    stringValue(member.baseRef, `${at}.baseRef`, 1, 256)
    stringValue(member.branchName, `${at}.branchName`, 1, 200)
    literal(/^[0-9a-f]{40}$|^[0-9a-f]{64}$/.test(String(member.baseSha)), [true], `${at}.baseSha`)
  })
  return value as TaskFolderPlan
}

/** A member worktree's state as the host's worktree registry has it now. */
export type TaskFolderMemberLifecycle =
  | 'creating'
  | 'ready'
  | 'archived'
  | 'failed'
  | 'removed'
  | 'missing'
  | 'other'

export type TaskFolderMember = TaskFolderPlan['members'][number] &
  Readonly<{
    /** The member's worktree, once it was made. */
    worktreeId?: string
    generation?: number
    lifecycle: TaskFolderMemberLifecycle
  }>

export type TaskFolderState = 'creating' | 'ready' | 'failed' | 'archived' | 'removed'

/** A task folder: one task over a set of worktrees, one per member repository. */
export type TaskFolder = Readonly<{
  id: string
  projectId: string
  taskName: string
  taskSlug: string
  branchName: string
  root: string
  state: TaskFolderState
  /** Why the create failed, after its rollback. */
  failure?: string
  members: readonly TaskFolderMember[]
  version: number
  createdAt: string
  updatedAt: string
}>

export type TaskFolderList = Readonly<{ items: readonly TaskFolder[] }>

/** The combined review: each member's change against its base, in layout order. */
export type TaskFolderReview = Readonly<{
  taskFolderId: string
  members: readonly Readonly<{
    repoId: string
    relativePath: string
    branchName: string
    baseRef: string
    worktreeId?: string
    generation?: number
    /** False when the member's worktree is gone or not readable. */
    available: boolean
    added: number
    removed: number
    filesChanged: number
  }>[]
}>

/** The remove preview: what blocks each member, so uncommitted work is never removed. */
export type TaskFolderRemovePlan = Readonly<{
  taskFolderId: string
  version: number
  blocked: boolean
  members: readonly Readonly<{
    repoId: string
    relativePath: string
    worktreeId: string
    blockers: readonly Readonly<{ code: string; detail: string }>[]
  }>[]
  digest: string
}>

const MEMBER_LIFECYCLES: readonly TaskFolderMemberLifecycle[] = [
  'creating',
  'ready',
  'archived',
  'failed',
  'removed',
  'missing',
  'other',
]
const TASK_FOLDER_STATES: readonly TaskFolderState[] = [
  'creating',
  'ready',
  'failed',
  'archived',
  'removed',
]

function membersArray(value: unknown, path: string): unknown[] {
  if (!Array.isArray(value) || value.length > TASK_FOLDER_MEMBERS_MAX)
    fail(path, `expected at most ${TASK_FOLDER_MEMBERS_MAX} members`)
  return value
}

function decodeRelativePath(value: unknown, path: string): void {
  if (relativeLayoutProblem(stringValue(value, path, 1, PATH_MAX)))
    fail(path, 'expected a task-relative path')
}

/** Strict decoder for one task folder (`dev.taskFolder.create`, `archive`, `remove`). */
export function decodeTaskFolder(value: unknown, path = 'reply.value'): TaskFolder {
  const item = record(value, path)
  exactKeys(
    item,
    [
      'id',
      'projectId',
      'taskName',
      'taskSlug',
      'branchName',
      'root',
      'state',
      'members',
      'version',
      'createdAt',
      'updatedAt',
    ],
    ['failure'],
    path
  )
  stringValue(item.id, `${path}.id`, 1, 256)
  stringValue(item.projectId, `${path}.projectId`, 1, 256)
  stringValue(item.taskName, `${path}.taskName`, 1, 80)
  stringValue(item.taskSlug, `${path}.taskSlug`, 1, 48)
  stringValue(item.branchName, `${path}.branchName`, 1, 200)
  stringValue(item.root, `${path}.root`, 1, 4096)
  literal(item.state, TASK_FOLDER_STATES, `${path}.state`)
  if (item.failure !== undefined) stringValue(item.failure, `${path}.failure`, 0, 2048)
  integerValue(item.version, `${path}.version`, 1)
  timestamp(item.createdAt, `${path}.createdAt`)
  timestamp(item.updatedAt, `${path}.updatedAt`)
  membersArray(item.members, `${path}.members`).forEach((entry, index) => {
    const at = `${path}.members[${index}]`
    const member = record(entry, at)
    exactKeys(
      member,
      ['repoId', 'relativePath', 'baseRef', 'branchName', 'baseSha', 'lifecycle'],
      ['worktreeId', 'generation'],
      at
    )
    stringValue(member.repoId, `${at}.repoId`, 1, 256)
    decodeRelativePath(member.relativePath, `${at}.relativePath`)
    stringValue(member.baseRef, `${at}.baseRef`, 1, 256)
    stringValue(member.branchName, `${at}.branchName`, 1, 200)
    if (!gitShaPattern.test(stringValue(member.baseSha, `${at}.baseSha`)))
      fail(`${at}.baseSha`, 'expected git sha')
    literal(member.lifecycle, MEMBER_LIFECYCLES, `${at}.lifecycle`)
    if (member.worktreeId !== undefined) stringValue(member.worktreeId, `${at}.worktreeId`, 1, 256)
    if (member.generation !== undefined) integerValue(member.generation, `${at}.generation`, 0)
  })
  return value as TaskFolder
}

/** Strict decoder for the `dev.taskFolder.list` reply. */
export function decodeTaskFolderList(value: unknown, path = 'reply.value'): TaskFolderList {
  const item = record(value, path)
  exactKeys(item, ['items'], [], path)
  if (!Array.isArray(item.items) || item.items.length > 500)
    fail(`${path}.items`, 'expected at most 500 task folders')
  item.items.forEach((entry, index) => decodeTaskFolder(entry, `${path}.items[${index}]`))
  return value as TaskFolderList
}

/** Strict decoder for the `dev.taskFolder.review` reply. */
export function decodeTaskFolderReview(value: unknown, path = 'reply.value'): TaskFolderReview {
  const item = record(value, path)
  exactKeys(item, ['taskFolderId', 'members'], [], path)
  stringValue(item.taskFolderId, `${path}.taskFolderId`, 1, 256)
  membersArray(item.members, `${path}.members`).forEach((entry, index) => {
    const at = `${path}.members[${index}]`
    const member = record(entry, at)
    exactKeys(
      member,
      [
        'repoId',
        'relativePath',
        'branchName',
        'baseRef',
        'available',
        'added',
        'removed',
        'filesChanged',
      ],
      ['worktreeId', 'generation'],
      at
    )
    stringValue(member.repoId, `${at}.repoId`, 1, 256)
    decodeRelativePath(member.relativePath, `${at}.relativePath`)
    stringValue(member.branchName, `${at}.branchName`, 1, 200)
    stringValue(member.baseRef, `${at}.baseRef`, 1, 256)
    literal(member.available, [true, false], `${at}.available`)
    integerValue(member.added, `${at}.added`, 0)
    integerValue(member.removed, `${at}.removed`, 0)
    integerValue(member.filesChanged, `${at}.filesChanged`, 0)
    if (member.worktreeId !== undefined) stringValue(member.worktreeId, `${at}.worktreeId`, 1, 256)
    if (member.generation !== undefined) integerValue(member.generation, `${at}.generation`, 0)
  })
  return value as TaskFolderReview
}

/** Strict decoder for the `dev.taskFolder.removePreview` reply. */
export function decodeTaskFolderRemovePlan(
  value: unknown,
  path = 'reply.value'
): TaskFolderRemovePlan {
  const item = record(value, path)
  exactKeys(item, ['taskFolderId', 'version', 'blocked', 'members', 'digest'], [], path)
  stringValue(item.taskFolderId, `${path}.taskFolderId`, 1, 256)
  integerValue(item.version, `${path}.version`, 1)
  literal(item.blocked, [true, false], `${path}.blocked`)
  if (!sha256Pattern.test(stringValue(item.digest, `${path}.digest`, 64, 64)))
    fail(`${path}.digest`, 'expected sha256')
  membersArray(item.members, `${path}.members`).forEach((entry, index) => {
    const at = `${path}.members[${index}]`
    const member = record(entry, at)
    exactKeys(member, ['repoId', 'relativePath', 'worktreeId', 'blockers'], [], at)
    stringValue(member.repoId, `${at}.repoId`, 1, 256)
    decodeRelativePath(member.relativePath, `${at}.relativePath`)
    stringValue(member.worktreeId, `${at}.worktreeId`, 1, 256)
    if (!Array.isArray(member.blockers) || member.blockers.length > 32)
      fail(`${at}.blockers`, 'expected at most 32 blockers')
    member.blockers.forEach((blocker, position) => {
      const where = `${at}.blockers[${position}]`
      const entryRecord = record(blocker, where)
      exactKeys(entryRecord, ['code', 'detail'], [], where)
      stringValue(entryRecord.code, `${where}.code`, 1, 64)
      stringValue(entryRecord.detail, `${where}.detail`, 0, 512)
    })
  })
  return value as TaskFolderRemovePlan
}
