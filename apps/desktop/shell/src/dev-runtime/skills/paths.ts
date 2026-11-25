// Where each harness reads skills from, for the skills inventory. Pure: the caller passes the home
// directory, the host environment and the project folders, so the table resolves the same way in
// a test as on a machine. Pi, Codex and Claude Code are the harnesses ADEA manages; every other
// harness is listed read-only as `other:<label>`.
import { isAbsolute, join, sep } from 'node:path'

import type { SkillScope, SkillVisibility } from '../../../../../../packages/types/src/dev-runtime'

/** Where a rule's path starts. `piAgent`, `codexHome` and `claudeConfig` honour
 *  PI_CODING_AGENT_DIR, CODEX_HOME and CLAUDE_CONFIG_DIR from the host environment. */
type SkillPathBase = 'home' | 'project' | 'piAgent' | 'codexHome' | 'claudeConfig'

export type SkillPathRule = Readonly<{
  harness: SkillVisibility
  scope: SkillScope
  base: SkillPathBase
  segments: readonly string[]
  /** How many folder levels under the root may hold a skill. */
  depth: number
  /** Folder names directly under the root that hold no installed skills. */
  skip?: readonly string[]
}>

export type SkillRoot = Readonly<{
  path: string
  scope: SkillScope
  /** The project folder whose ancestry produced this root (project scope only). */
  projectDir?: string
  harnesses: readonly SkillVisibility[]
  depth: number
  skip: readonly string[]
}>

/**
 * ADEA's verified table for the managed harnesses. Pi reads its own folders and the shared
 * `.agents/skills`; Codex reads `.agents/skills` and its legacy `$CODEX_HOME/skills`; Claude Code
 * reads only `.claude` folders. Project rules apply to every folder from the project up to its git
 * root, which is how each of them walks a project's ancestry. Checked against real runs of Pi 1.6.1,
 * Codex 0.172.0 and Claude Code 2.1.332 (docs/evidence/skills-harness-interop.md).
 */
export const MANAGED_SKILL_PATHS: readonly SkillPathRule[] = Object.freeze([
  { harness: 'pi', scope: 'global', base: 'piAgent', segments: ['skills'], depth: 3 },
  { harness: 'pi', scope: 'global', base: 'home', segments: ['.agents', 'skills'], depth: 3 },
  { harness: 'pi', scope: 'project', base: 'project', segments: ['.pi', 'skills'], depth: 3 },
  { harness: 'pi', scope: 'project', base: 'project', segments: ['.agents', 'skills'], depth: 3 },
  { harness: 'codex', scope: 'global', base: 'codexHome', segments: ['skills'], depth: 3 },
  { harness: 'codex', scope: 'global', base: 'home', segments: ['.agents', 'skills'], depth: 3 },
  {
    harness: 'codex',
    scope: 'project',
    base: 'project',
    segments: ['.agents', 'skills'],
    depth: 3,
  },
  {
    harness: 'claude-code',
    scope: 'global',
    base: 'claudeConfig',
    segments: ['skills'],
    depth: 3,
  },
  {
    harness: 'claude-code',
    scope: 'project',
    base: 'project',
    segments: ['.claude', 'skills'],
    depth: 3,
  },
])

/** Harnesses ADEA lists but does not manage, kept from the installed-skills scan. */
export const OTHER_SKILL_PATHS: readonly SkillPathRule[] = Object.freeze([
  {
    harness: 'other:Agents',
    scope: 'global',
    base: 'home',
    segments: ['.config', 'agents', 'skills'],
    depth: 3,
  },
  {
    harness: 'other:Claude Code plugins',
    scope: 'global',
    base: 'claudeConfig',
    segments: ['plugins'],
    depth: 7,
    skip: ['marketplaces', 'repos'],
  },
  {
    harness: 'other:OpenCode',
    scope: 'global',
    base: 'home',
    segments: ['.config', 'opencode', 'skills'],
    depth: 3,
  },
  {
    harness: 'other:Cursor',
    scope: 'global',
    base: 'home',
    segments: ['.cursor', 'skills'],
    depth: 3,
  },
  {
    harness: 'other:Gemini',
    scope: 'global',
    base: 'home',
    segments: ['.gemini', 'skills'],
    depth: 3,
  },
  {
    harness: 'other:Copilot',
    scope: 'global',
    base: 'home',
    segments: ['.copilot', 'skills'],
    depth: 3,
  },
])

/** One upstream `skills` agent, as `getSupportedAgents()` describes it. */
export type UpstreamAgent = Readonly<{
  id: string
  name: string
  projectSkillsDir: string
  globalSkillsDir: string | null
}>

const MANAGED_IDS = new Set(['pi', 'codex', 'claude-code', 'universal'])
const LABEL = /^[^\p{Cc}]{1,64}$/u

/** Upstream's agent table as read-only `other:` rules; managed harnesses keep ADEA's table. */
export function rulesFromUpstreamAgents(
  agents: readonly UpstreamAgent[],
  home: string
): SkillPathRule[] {
  const rules: SkillPathRule[] = []
  for (const agent of agents) {
    if (MANAGED_IDS.has(agent.id) || !LABEL.test(agent.name)) continue
    const harness = `other:${agent.name}` as const
    const project = agent.projectSkillsDir.split(/[\\/]/).filter(Boolean)
    if (project.length > 0 && !project.includes('..') && !isAbsolute(agent.projectSkillsDir))
      rules.push({ harness, scope: 'project', base: 'project', segments: project, depth: 3 })
    const global = agent.globalSkillsDir
    if (global && isAbsolute(global) && (global === home || global.startsWith(home + sep))) {
      const segments = global.slice(home.length).split(/[\\/]/).filter(Boolean)
      if (segments.length > 0 && !segments.includes('..'))
        rules.push({ harness, scope: 'global', base: 'home', segments, depth: 3 })
    }
  }
  return rules
}

/** Pi's agent folder: PI_CODING_AGENT_DIR when it is absolute or starts with `~` (Pi expands
 *  it), otherwise `~/.pi/agent`. */
export function piAgentDir(home: string, env: Readonly<Record<string, string | undefined>>) {
  const configured = env.PI_CODING_AGENT_DIR?.trim()
  if (configured === '~') return home
  if (configured?.startsWith('~/')) return join(home, configured.slice(2))
  return configured && isAbsolute(configured) ? configured : join(home, '.pi', 'agent')
}

function baseDirectory(
  base: SkillPathBase,
  home: string,
  env: Readonly<Record<string, string | undefined>>
): string | undefined {
  if (base === 'home') return home
  if (base === 'piAgent') return piAgentDir(home, env)
  if (base === 'codexHome') {
    const configured = env.CODEX_HOME?.trim()
    return configured && isAbsolute(configured) ? configured : join(home, '.codex')
  }
  if (base === 'claudeConfig') {
    const configured = env.CLAUDE_CONFIG_DIR?.trim()
    return configured && isAbsolute(configured) ? configured : join(home, '.claude')
  }
  return undefined
}

/**
 * Every folder to scan for the requested scopes, one row per path with every harness that reads
 * it. `projectDirs` is the project's ancestry, nearest first (see `projectAncestry`).
 */
export function resolveSkillRoots(
  input: Readonly<{
    home: string
    env: Readonly<Record<string, string | undefined>>
    scopes: readonly SkillScope[]
    projectDirs?: readonly string[]
    rules?: readonly SkillPathRule[]
  }>
): SkillRoot[] {
  const rules = input.rules ?? [...MANAGED_SKILL_PATHS, ...OTHER_SKILL_PATHS]
  const roots = new Map<string, { root: SkillRoot; harnesses: SkillVisibility[] }>()
  const add = (path: string, rule: SkillPathRule, projectDir?: string) => {
    const known = roots.get(path)
    if (known) {
      if (!known.harnesses.includes(rule.harness)) known.harnesses.push(rule.harness)
      return
    }
    const harnesses = [rule.harness]
    roots.set(path, {
      harnesses,
      root: {
        path,
        scope: rule.scope,
        ...(projectDir ? { projectDir } : {}),
        harnesses,
        depth: rule.depth,
        skip: rule.skip ?? [],
      },
    })
  }
  for (const scope of input.scopes) {
    for (const rule of rules) {
      if (rule.scope !== scope) continue
      if (rule.base === 'project') {
        for (const dir of input.projectDirs ?? []) add(join(dir, ...rule.segments), rule, dir)
        continue
      }
      const base = baseDirectory(rule.base, input.home, input.env)
      if (base) add(join(base, ...rule.segments), rule)
    }
  }
  return [...roots.values()].map(({ root, harnesses }) => ({
    ...root,
    harnesses: harnesses.toSorted(),
  }))
}
