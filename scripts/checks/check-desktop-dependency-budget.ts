import { Effect } from 'effect'
import { execFileSync } from 'node:child_process'

import { mergeRequestChangedPaths } from '../ci/ci-changed-paths.ts'
import { hostSync, runHostSync } from '../tooling/host-effect.ts'

type Env = Readonly<Record<string, string | undefined>>
type RecordValue = Record<string, unknown>

const scriptPath = 'scripts/checks/check-desktop-dependency-budget.ts'
const relevant = /(?:^|\/)(?:@adea-ai\/ui|@lucide\/solid)(?:$|@|\/)/
const exactSha = /^[0-9a-f]{40}$/

function record(value: unknown): RecordValue {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new Error('Unexpected Bun lock object')
  return value as RecordValue
}

export function isDesktopBudgetMergeRequest(env: Env): boolean {
  return (
    env.CI_PIPELINE_SOURCE === 'merge_request_event' &&
    env.CI_MERGE_REQUEST_EVENT_TYPE === 'detached' &&
    env.CI_PROJECT_ID === '88672280' &&
    env.CI_MERGE_REQUEST_SOURCE_PROJECT_ID === env.CI_PROJECT_ID &&
    env.CI_MERGE_REQUEST_PROJECT_ID === env.CI_PROJECT_ID &&
    !!env.CI_DEFAULT_BRANCH &&
    env.CI_MERGE_REQUEST_TARGET_BRANCH_NAME === env.CI_DEFAULT_BRANCH &&
    env.CI_MERGE_REQUEST_DRAFT !== 'true'
  )
}

/** Retain workspace declarations, resolved rows (including aliases), and their placement. */
export function desktopDependencySignature(text: string): string {
  const lock = record(Bun.JSONC.parse(text))
  // Entries are built by this call, so sorting them in place is the same as `toSorted`.
  // oxlint-disable-next-line unicorn/no-array-sort -- ES2022 library target
  const workspaces = Object.entries(record(lock.workspaces)).sort()
  // oxlint-disable-next-line unicorn/no-array-sort -- ES2022 library target
  const packages = Object.entries(record(lock.packages)).sort()
  const rows = packages.filter(([key, value]) => {
    if (!Array.isArray(value) || typeof value[0] !== 'string')
      throw new Error('Unexpected Bun package row')
    return relevant.test(key) || relevant.test(value[0].replace(/^npm:/, ''))
  })
  if (!rows.length) throw new Error('No desktop dependency rows in Bun lock')
  const declarations = workspaces.flatMap(([path, row]) =>
    ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies'].flatMap(
      (field) => {
        const deps = record(row)[field]
        return deps === undefined
          ? []
          : Object.entries(record(deps))
              // oxlint-disable-next-line unicorn/no-array-sort -- ES2022 library target
              .sort()
              .filter(
                ([key, value]) =>
                  relevant.test(key) ||
                  (typeof value === 'string' && relevant.test(value.replace(/^npm:/, '')))
              )
              .map(([key, value]) => [path, field, key, value])
      }
    )
  )
  return JSON.stringify({ rows, declarations })
}

export function needsDesktopDependencyBudget(
  changedPaths: () => readonly string[],
  readLock: (side: 'base' | 'head') => string
): boolean {
  try {
    const paths = changedPaths()
    if (paths.some((path) => path === scriptPath || path === 'scripts/ci/ci-changed-paths.ts'))
      return true
    if (!paths.includes('bun.lock')) return false
    return (
      desktopDependencySignature(readLock('base')) !== desktopDependencySignature(readLock('head'))
    )
  } catch {
    // Missing history, invalid data and unknown formats must not turn into a successful skip.
    return true
  }
}

const git = (args: string[]) =>
  execFileSync('git', args, { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024, timeout: 20_000 })

/** What the budget check reads and runs, so a test can hand it its own. */
type BudgetPorts = {
  readGit: typeof git
  changedPaths: typeof mergeRequestChangedPaths
  build: (env: Env) => number
  log: (message: string) => void
}

const defaultPorts: BudgetPorts = {
  readGit: git,
  changedPaths: mergeRequestChangedPaths,
  build: (buildEnv) =>
    Bun.spawnSync(['bun', '--no-env-file', 'apps/desktop/scripts/client.ts'], {
      env: buildEnv,
      stdin: 'ignore',
      stdout: 'inherit',
      stderr: 'inherit',
    }).exitCode ?? 1,
  log: (message) => console.log(message),
}

export const runDesktopDependencyBudgetEffect = (env: Env, ports: BudgetPorts = defaultPorts) =>
  Effect.gen(function* () {
    if (!isDesktopBudgetMergeRequest(env)) return 0
    const head = env.CI_COMMIT_SHA
    const base = env.CI_MERGE_REQUEST_DIFF_BASE_SHA
    const needed = yield* hostSync(() =>
      needsDesktopDependencyBudget(
        () => {
          if (
            !head ||
            !base ||
            !exactSha.test(head) ||
            !exactSha.test(base) ||
            ports.readGit(['rev-parse', 'HEAD']).trim() !== head
          )
            throw new Error('Unable to bind checkout to the exact MR head')
          return ports.changedPaths(env)
        },
        (side) => ports.readGit(['show', `${side === 'base' ? base : head}:bun.lock`])
      )
    )
    if (!needed) {
      ports.log('Desktop dependency budget: no UI or Lucide resolution changes.')
      return 0
    }
    ports.log('Desktop dependency budget: checking the exact hosted client bundle.')
    return yield* hostSync(() => ports.build({ ...env, ADEA_DESKTOP_RELEASE_BUILD: 'true' }))
  })

export function runDesktopDependencyBudget(env: Env, ports: BudgetPorts = defaultPorts): number {
  return runHostSync(runDesktopDependencyBudgetEffect(env, ports))
}

if (import.meta.main) process.exitCode = runDesktopDependencyBudget(process.env)
