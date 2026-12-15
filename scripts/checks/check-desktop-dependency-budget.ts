import { execFileSync } from 'node:child_process'

import { mergeRequestChangedPaths } from '../ci/ci-changed-paths.ts'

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
  const workspaces = Object.entries(record(lock.workspaces)).toSorted()
  const packages = Object.entries(record(lock.packages)).toSorted()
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
              .toSorted()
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

function main(): void {
  const env = process.env
  if (!isDesktopBudgetMergeRequest(env)) return
  const head = env.CI_COMMIT_SHA
  const base = env.CI_MERGE_REQUEST_DIFF_BASE_SHA
  const needed = needsDesktopDependencyBudget(
    () => {
      if (
        !head ||
        !base ||
        !exactSha.test(head) ||
        !exactSha.test(base) ||
        git(['rev-parse', 'HEAD']).trim() !== head
      )
        throw new Error('Unable to bind checkout to the exact MR head')
      return mergeRequestChangedPaths(env)
    },
    (side) => git(['show', `${side === 'base' ? base : head}:bun.lock`])
  )
  if (!needed) {
    console.log('Desktop dependency budget: no UI or Lucide resolution changes.')
    return
  }
  console.log('Desktop dependency budget: checking the exact hosted client bundle.')
  const result = Bun.spawnSync(['bun', '--no-env-file', 'apps/desktop/scripts/client.ts'], {
    env: { ...env, ADEA_DESKTOP_RELEASE_BUILD: 'true' },
    stdin: 'ignore',
    stdout: 'inherit',
    stderr: 'inherit',
  })
  process.exitCode = result.exitCode ?? 1
}

if (import.meta.main) main()
