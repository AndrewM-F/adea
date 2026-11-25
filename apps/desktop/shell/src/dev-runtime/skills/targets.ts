// Where an install puts a skill for the harnesses the person picked. Pure: the caller passes the
// home directory, the host environment and the project folder.
//
// One real folder per skill, the canonical copy, and a link into every other selected harness's
// folder. The folder is chosen so no harness outside the selection reads it unless the person
// picked a combination that needs a shared folder (Codex reads project skills only from
// `.agents/skills`, which Pi reads too); any such harness is reported in `alsoVisibleTo`, never
// added silently.
import { isAbsolute, join } from 'node:path'

import type { SkillHarness, SkillScope } from '../../../../../../packages/types/src/dev-runtime'

import { SkillError } from './errors'
import { piAgentDir, resolveSkillRoots } from './paths'

export type SkillTargets = Readonly<{
  /** The folder the skill's files are written to. */
  canonical: string
  /** The harnesses the canonical folder serves directly. */
  canonicalHarnesses: readonly SkillHarness[]
  /** A link per harness whose folder is not the canonical one. */
  links: readonly Readonly<{ harness: SkillHarness; path: string }>[]
  /** Harnesses that will read the skill although they were not selected. */
  alsoVisibleTo: readonly SkillHarness[]
}>

/** Upstream's folder name for a skill name (`sanitizeName` in skills@1.9.0). */
export function skillFolderName(name: string): string {
  return (
    name
      .toLowerCase()
      .replace(/[^a-z0-9._]+/g, '-')
      .replace(/^[.-]+|[.-]+$/g, '')
      .slice(0, 255) || 'unnamed-skill'
  )
}

/** The project folder as a plan accepts it: absolute and without `..` segments. */
export function checkProjectRoot(projectRoot: string | undefined, scope: SkillScope) {
  if (scope === 'global') {
    if (projectRoot !== undefined)
      throw new SkillError('unsafe-path', 'a global install takes no project folder')
    return undefined
  }
  if (!projectRoot) throw new SkillError('unsafe-path', 'choose a project folder')
  if (!isAbsolute(projectRoot) || projectRoot.split(/[\\/]/).includes('..'))
    throw new SkillError('unsafe-path', 'the project folder must be an absolute path')
  return projectRoot
}

function configured(value: string | undefined, fallback: string) {
  const text = value?.trim()
  return text && isAbsolute(text) ? text : fallback
}

/** The skills folder a harness gets when it is the only one selected. */
function ownFolder(
  harness: SkillHarness,
  scope: SkillScope,
  home: string,
  env: Readonly<Record<string, string | undefined>>,
  projectRoot?: string
): string {
  if (scope === 'project') {
    const root = projectRoot!
    if (harness === 'pi') return join(root, '.pi', 'skills')
    if (harness === 'codex') return join(root, '.agents', 'skills')
    return join(root, '.claude', 'skills')
  }
  if (harness === 'pi') return join(piAgentDir(home, env), 'skills')
  if (harness === 'codex') return join(configured(env.CODEX_HOME, join(home, '.codex')), 'skills')
  return join(configured(env.CLAUDE_CONFIG_DIR, join(home, '.claude')), 'skills')
}

export function resolveSkillTargets(
  input: Readonly<{
    scope: SkillScope
    projectRoot?: string
    home: string
    env: Readonly<Record<string, string | undefined>>
    harnesses: readonly SkillHarness[]
    folder: string
  }>
): SkillTargets {
  const selected = [...new Set(input.harnesses)]
  if (selected.length === 0)
    throw new SkillError('unsupported-harness', 'choose at least one harness')
  const projectRoot = checkProjectRoot(input.projectRoot, input.scope)
  // Each folder written to, with the selected harnesses it serves.
  const folders = new Map<string, SkillHarness[]>()
  const add = (folder: string, harness: SkillHarness) =>
    folders.set(folder, [...(folders.get(folder) ?? []), harness])
  if (selected.includes('pi') && selected.includes('codex')) {
    const shared =
      input.scope === 'project'
        ? join(projectRoot!, '.agents', 'skills')
        : join(input.home, '.agents', 'skills')
    add(shared, 'pi')
    add(shared, 'codex')
  } else {
    for (const harness of selected.filter((entry) => entry !== 'claude-code'))
      add(ownFolder(harness, input.scope, input.home, input.env, projectRoot), harness)
  }
  if (selected.includes('claude-code'))
    add(ownFolder('claude-code', input.scope, input.home, input.env, projectRoot), 'claude-code')

  const [first, ...rest] = [...folders.entries()]
  const canonical = join(first![0], input.folder)
  const links = rest.flatMap(([folder, harnesses]) =>
    harnesses.map((harness) => ({ harness, path: join(folder, input.folder) }))
  )

  // Which managed harnesses read each folder written to, from the same table the inventory uses.
  const roots = resolveSkillRoots({
    home: input.home,
    env: input.env,
    scopes: [input.scope],
    ...(projectRoot ? { projectDirs: [projectRoot] } : {}),
  })
  const readers = new Set<SkillHarness>()
  for (const folder of folders.keys())
    for (const root of roots)
      if (root.path === folder)
        for (const harness of root.harnesses)
          if (harness === 'pi' || harness === 'codex' || harness === 'claude-code')
            readers.add(harness)
  return {
    canonical,
    canonicalHarnesses: first![1],
    links,
    alsoVisibleTo: [...readers].filter((harness) => !selected.includes(harness)).toSorted(),
  }
}

/**
 * Whether a relative path inside a staged skill is safe to write: `/`-separated, no empty, `.` or
 * `..` segment, no absolute or drive prefix, no control characters, and bounded.
 */
export function isSafeRelativePath(path: string): boolean {
  if (path.length === 0 || path.length > 1024) return false
  if (path.startsWith('/') || /^[A-Za-z]:/.test(path) || path.includes('\\')) return false
  if (/\p{Cc}/u.test(path)) return false
  return path.split('/').every((part) => part.length > 0 && part !== '.' && part !== '..')
}
