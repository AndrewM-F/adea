// Repository-defined project actions (adea#396): the `.adea/actions.json` grammar.
//
// `.adea/` is already the repository's own versioned configuration folder (the shared agent
// configuration keeps `agent-config.json`, `entry-points.json` and `backend-checks.json` there,
// each with a `version`), so actions live beside them rather than in a second configuration
// owner. The manifest is data from a repository, which may be anyone's: nothing in it runs until
// the owner approves it on this machine, and the grammar refuses what an approval preview could
// not make safe to read:
//
// - commands are argv arrays, never command text: a shell or interpreter given inline code
//   (`sh -c`, `bash -ec`, `node -e`, `python -c`, `cmd /c`, `pwsh -Command`) is refused;
// - a program is a bare name found on PATH or a path inside the checkout (no `..`, no absolute
//   path, which would not be the same file on a teammate's machine);
// - `cwd` is a relative folder inside the checkout;
// - environment entries are variable names whose values come from this machine at run time; a
//   value, or an argument that looks like a credential, is refused;
// - unknown keys are refused, and every limit is explicit.
//
// The shape follows T3 Code's project scripts and Orca's `orca.yaml` setup hooks (design reference
// only; no code was taken from either), hardened to Adea's argv-only bootstrap contract.
import { createHash } from 'node:crypto'

import {
  PROJECT_ACTIONS_MAX,
  PROJECT_ACTION_PROBLEMS_MAX,
  projectActionKinds,
  type ProjectActionKind,
  type ProjectActionProblem,
} from '../../../../../../packages/types/src/dev-runtime-project-actions'
import { stepExecutableName } from '../worktrees/bootstrap'

const PROJECT_ACTIONS_MANIFEST_VERSION = 1
/** The manifest file is read whole; anything larger is refused unread. */
export const PROJECT_ACTIONS_MANIFEST_MAX_BYTES = 64 * 1024
/** Non-dev actions stop after 15 minutes unless they say otherwise (the bootstrap default). */
export const PROJECT_ACTION_DEFAULT_TIMEOUT_SECONDS = 15 * 60
const NON_DEV_TIMEOUT_MAX_SECONDS = 60 * 60
const DEV_TIMEOUT_MAX_SECONDS = 24 * 60 * 60

export type ManifestAction = Readonly<{
  id: string
  label: string
  kind: ProjectActionKind
  argv: readonly string[]
  cwd: string
  envKeys: readonly string[]
  timeoutSeconds?: number
}>

export type ProjectActionsManifest = Readonly<{
  version: 1
  actions: readonly ManifestAction[]
  /** One default action per kind, by id. */
  defaults: Readonly<Partial<Record<ProjectActionKind, string>>>
  /** Actions run, in order, when Adea creates a worktree (after `.worktreeinclude`). */
  worktreeSetup?: readonly string[]
}>

export type ManifestParseResult =
  | Readonly<{ ok: true; manifest: ProjectActionsManifest; digest: string }>
  | Readonly<{ ok: false; problems: readonly ProjectActionProblem[] }>

const ACTION_ID = /^[a-z0-9][a-z0-9-]{0,63}$/
const ENV_KEY = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/
/** C0 controls and DEL: never part of a label, a path or a program name. */
function hasControl(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index)
    if (code < 0x20 || code === 0x7f) return true
  }
  return false
}

/** Shells and interpreters, by bare program name, and the flags that make them run argument text. */
const INLINE_CODE_FLAGS: ReadonlyMap<string, RegExp> = new Map([
  // POSIX shells: any flag cluster that includes `c` (`-c`, `-ec`, `-lc`), or `-s` (stdin text).
  ...['sh', 'bash', 'zsh', 'dash', 'ksh', 'fish', 'csh', 'tcsh', 'ash', 'busybox'].map(
    (name) => [name, /^(?:-[A-Za-z]*[cs][A-Za-z]*|--command|--init-command)$/] as const
  ),
  ['cmd', /^\/[ckCK]$/],
  ...['powershell', 'pwsh'].map((name) => [name, /^-(?:c|command|encodedcommand|ec|e)$/i] as const),
  ...['node', 'bun', 'deno', 'tsx', 'ts-node'].map(
    (name) => [name, /^(?:-e|-p|--eval|--print|eval)$/] as const
  ),
  ...['python', 'python3', 'python2', 'pypy', 'pypy3'].map(
    (name) => [name, /^-[A-Za-z]*c[A-Za-z]*$/] as const
  ),
  ...['ruby', 'perl'].map((name) => [name, /^-[A-Za-z]*e[A-Za-z]*$/] as const),
  ['php', /^-r$/],
  ['osascript', /^-e$/],
  // `env -S "cmd args"` splits a string into a command line.
  ['env', /^(?:-[A-Za-z]*S[A-Za-z]*|--split-string(?:=.*)?)$/],
])

/** Arguments that carry a credential rather than name one. Matched case-insensitively. */
const SECRET_VALUE_PATTERNS: readonly RegExp[] = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}/,
  /\bgithub_pat_[A-Za-z0-9_]{20,}/,
  /\bglpat-[A-Za-z0-9_-]{16,}/,
  /\bxox[abpors]-[A-Za-z0-9-]{10,}/,
  /\bsk-(?:ant-|proj-)?[A-Za-z0-9_-]{20,}/,
  /\bAKIA[0-9A-Z]{16}\b/,
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/,
  // userinfo with a password in a URL: scheme://user:password@host
  /^[a-z][a-z0-9+.-]*:\/\/[^/@\s:]+:[^/@\s]+@/i,
]
/** `--token=value`, `PASSWORD=value`: a secret-named option or assignment given a value. */
const SECRET_ASSIGNMENT =
  /^(?:--?)?[A-Za-z0-9_.-]*(?:token|secret|password|passwd|api[_-]?key|private[_-]?key|credential)[A-Za-z0-9_.-]*=.+$/i

function problem(problems: ProjectActionProblem[], path: string, message: string): void {
  if (problems.length < PROJECT_ACTION_PROBLEMS_MAX) problems.push({ path, message })
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function unknownKeys(
  problems: ProjectActionProblem[],
  value: Record<string, unknown>,
  allowed: readonly string[],
  path: string
): void {
  for (const key of Object.keys(value))
    if (!allowed.includes(key)) problem(problems, path ? `${path}.${key}` : key, 'unknown key')
}

/** A checkout-relative folder or program path: `/`-separated, no `.`/`..`, never absolute. */
export function relativePathProblem(value: string): string | undefined {
  if (value.length > 512) return 'is longer than 512 characters'
  if (hasControl(value)) return 'contains a control character'
  if (value.includes('\\')) return 'uses a backslash; write paths with /'
  if (value.startsWith('/') || /^[A-Za-z]:/.test(value) || value.startsWith('~'))
    return 'must be relative to the checkout'
  const segments = value.split('/')
  for (const [index, segment] of segments.entries()) {
    if (segment === '..') return 'must stay inside the checkout (no ..)'
    if (segment === '' && index !== segments.length - 1) return 'has an empty path segment'
  }
  return undefined
}

/** Why an argv cannot be approved, or `undefined` when it can. Exported for the runner and tests. */
export function argvProblem(argv: readonly string[]): string | undefined {
  if (argv.length < 1 || argv.length > 64) return 'needs 1 to 64 entries'
  for (const arg of argv) {
    if (typeof arg !== 'string' || arg.length < 1 || arg.length > 4096)
      return 'entries must be strings of 1 to 4096 characters'
    if (arg.includes(String.fromCharCode(0))) return 'entries must not contain NUL characters'
  }
  const program = argv[0]!
  if (hasControl(program)) return 'program contains a control character'
  const flags = INLINE_CODE_FLAGS.get(stepExecutableName(program))
  if (flags && argv.slice(1).some((arg) => flags.test(arg)))
    return 'runs command text through a shell or interpreter; name a program or script instead'
  if (program.includes('/') || program.includes('\\')) {
    const pathProblem = relativePathProblem(program.startsWith('./') ? program.slice(2) : program)
    if (pathProblem) return `program path ${pathProblem}`
  }
  for (const arg of argv) {
    if (SECRET_VALUE_PATTERNS.some((pattern) => pattern.test(arg)) || SECRET_ASSIGNMENT.test(arg))
      return 'contains what looks like a secret value; pass it through an environment variable name'
  }
  return undefined
}

function stringArray(
  problems: ProjectActionProblem[],
  value: unknown,
  path: string,
  max: number
): string[] | undefined {
  if (!Array.isArray(value) || value.some((entry) => typeof entry !== 'string')) {
    problem(problems, path, 'must be a list of strings')
    return undefined
  }
  if (value.length > max) {
    problem(problems, path, `has more than ${max} entries`)
    return undefined
  }
  return value as string[]
}

function parseAction(
  problems: ProjectActionProblem[],
  value: unknown,
  path: string
): ManifestAction | undefined {
  if (!isRecord(value)) {
    problem(problems, path, 'must be an object')
    return undefined
  }
  const before = problems.length
  unknownKeys(
    problems,
    value,
    ['id', 'label', 'kind', 'argv', 'cwd', 'env', 'timeoutSeconds'],
    path
  )
  const { id, label, kind, cwd, timeoutSeconds } = value
  if (typeof id !== 'string' || !ACTION_ID.test(id))
    problem(problems, `${path}.id`, 'must be 1 to 64 lowercase letters, digits or -')
  if (typeof label !== 'string' || label.trim().length < 1 || label.length > 80)
    problem(problems, `${path}.label`, 'must be 1 to 80 characters')
  else if (hasControl(label)) problem(problems, `${path}.label`, 'contains a control character')
  if (typeof kind !== 'string' || !(projectActionKinds as readonly string[]).includes(kind))
    problem(problems, `${path}.kind`, `must be one of ${projectActionKinds.join(', ')}`)
  const argv = stringArray(problems, value.argv, `${path}.argv`, 64)
  if (argv) {
    const reason = argvProblem(argv)
    if (reason) problem(problems, `${path}.argv`, reason)
  }
  if (cwd !== undefined) {
    if (typeof cwd !== 'string') problem(problems, `${path}.cwd`, 'must be a string')
    else if (cwd !== '') {
      const reason = relativePathProblem(cwd)
      if (reason) problem(problems, `${path}.cwd`, reason)
    }
  }
  let envKeys: string[] = []
  if (value.env !== undefined) {
    if (isRecord(value.env)) {
      problem(
        problems,
        `${path}.env`,
        'must list variable names only; values come from this machine, never the repository'
      )
    } else {
      const keys = stringArray(problems, value.env, `${path}.env`, 32)
      if (keys) {
        for (const [index, key] of keys.entries()) {
          if (key.includes('='))
            problem(problems, `${path}.env[${index}]`, 'must be a name, never NAME=value')
          else if (!ENV_KEY.test(key))
            problem(problems, `${path}.env[${index}]`, 'is not a valid variable name')
        }
        if (new Set(keys).size !== keys.length)
          problem(problems, `${path}.env`, 'lists a name twice')
        envKeys = keys
      }
    }
  }
  if (timeoutSeconds !== undefined) {
    const max = kind === 'dev' ? DEV_TIMEOUT_MAX_SECONDS : NON_DEV_TIMEOUT_MAX_SECONDS
    if (
      typeof timeoutSeconds !== 'number' ||
      !Number.isSafeInteger(timeoutSeconds) ||
      timeoutSeconds < 1 ||
      timeoutSeconds > max
    )
      problem(problems, `${path}.timeoutSeconds`, `must be a whole number from 1 to ${max}`)
  }
  if (problems.length !== before) return undefined
  return {
    id: id as string,
    label: (label as string).trim(),
    kind: kind as ProjectActionKind,
    argv: [...argv!],
    cwd: typeof cwd === 'string' ? cwd.replace(/\/$/, '') : '',
    envKeys,
    ...(timeoutSeconds !== undefined ? { timeoutSeconds: timeoutSeconds as number } : {}),
  }
}

/** sha256 of canonical JSON (sorted keys), so formatting and key order never move a digest. */
function canonicalDigest(value: unknown): string {
  const canonical = (input: unknown): unknown => {
    if (Array.isArray(input)) return input.map(canonical)
    if (isRecord(input))
      return Object.fromEntries(
        Object.keys(input)
          .toSorted()
          .map((key) => [key, canonical(input[key])])
      )
    return input
  }
  return createHash('sha256')
    .update(JSON.stringify(canonical(value)))
    .digest('hex')
}

/** The digest an action's approval binds: everything that decides what runs, and where. */
export function actionDigest(action: ManifestAction): string {
  return canonicalDigest({ schema: 'adea.project-action.v1', ...action })
}

/** Parses and validates the manifest text. Every problem is reported, up to the cap. */
export function parseProjectActionsManifest(text: string): ManifestParseResult {
  const problems: ProjectActionProblem[] = []
  if (new TextEncoder().encode(text).byteLength > PROJECT_ACTIONS_MANIFEST_MAX_BYTES)
    return { ok: false, problems: [{ path: '', message: 'is larger than 64 KiB' }] }
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch (error) {
    return {
      ok: false,
      problems: [{ path: '', message: `is not valid JSON (${(error as Error).message})` }],
    }
  }
  if (!isRecord(parsed))
    return { ok: false, problems: [{ path: '', message: 'must be an object' }] }
  unknownKeys(problems, parsed, ['$schema', 'version', 'actions', 'defaults', 'worktree'], '')
  if (parsed.version !== PROJECT_ACTIONS_MANIFEST_VERSION)
    problem(problems, 'version', 'must be 1 (this version of ADEA reads version 1)')
  const actions: ManifestAction[] = []
  if (!Array.isArray(parsed.actions)) problem(problems, 'actions', 'must be a list')
  else if (parsed.actions.length > PROJECT_ACTIONS_MAX)
    problem(problems, 'actions', `has more than ${PROJECT_ACTIONS_MAX} actions`)
  else {
    for (const [index, entry] of parsed.actions.entries()) {
      const action = parseAction(problems, entry, `actions[${index}]`)
      if (!action) continue
      if (actions.some((other) => other.id === action.id))
        problem(problems, `actions[${index}].id`, `repeats the id ${action.id}`)
      else actions.push(action)
    }
  }
  const byId = new Map(actions.map((action) => [action.id, action]))
  const defaults: Partial<Record<ProjectActionKind, string>> = {}
  if (parsed.defaults !== undefined) {
    if (!isRecord(parsed.defaults)) problem(problems, 'defaults', 'must be an object')
    else {
      unknownKeys(problems, parsed.defaults, projectActionKinds, 'defaults')
      for (const kind of projectActionKinds) {
        const id = parsed.defaults[kind]
        if (id === undefined) continue
        const action = typeof id === 'string' ? byId.get(id) : undefined
        if (!action) problem(problems, `defaults.${kind}`, 'must name an action')
        else if (action.kind !== kind)
          problem(problems, `defaults.${kind}`, `names a ${action.kind} action`)
        else defaults[kind] = id as string
      }
    }
  }
  let worktreeSetup: string[] | undefined
  if (parsed.worktree !== undefined) {
    if (!isRecord(parsed.worktree)) problem(problems, 'worktree', 'must be an object')
    else {
      unknownKeys(problems, parsed.worktree, ['setup'], 'worktree')
      const ids = stringArray(problems, parsed.worktree.setup, 'worktree.setup', 8)
      if (ids) {
        for (const [index, id] of ids.entries()) {
          const action = byId.get(id)
          if (!action) problem(problems, `worktree.setup[${index}]`, 'must name an action')
          else if (action.kind !== 'setup')
            problem(problems, `worktree.setup[${index}]`, 'must name a setup action')
          else if (ids.indexOf(id) !== index)
            problem(problems, `worktree.setup[${index}]`, 'repeats an action')
        }
        worktreeSetup = ids
      }
    }
  }
  if (problems.length > 0) return { ok: false, problems }
  const manifest: ProjectActionsManifest = {
    version: 1,
    actions,
    defaults,
    ...(worktreeSetup && worktreeSetup.length > 0 ? { worktreeSetup } : {}),
  }
  return { ok: true, manifest, digest: canonicalDigest(manifest) }
}
