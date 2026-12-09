// The one door to the MIT `skills` package (vercel-labs/skills), pinned to 1.9.1. Only its public
// API is used: resolveSource, installSkills, listSkills, removeSkills, getSupportedAgents,
// detectAgents and isDiagnostic. `update` and `check` exist only in its CLI, which needs Node, so
// ADEA never shells out to it; #276 builds update from resolveSource and digests.
//
// It loads on the first skills operation, never at shell start, and refuses any other version.
// Telemetry is off on every call. The process environment is left alone: setting
// DISABLE_TELEMETRY or DO_NOT_TRACK here would leak into every harness the shell spawns.
// scripts/checks/skills-upstream-boundary.test.ts keeps every other module from importing the package.
import type * as Skills from 'skills'

import { SkillError } from './errors'

const SKILLS_UPSTREAM_VERSION = '1.9.1'

type SkillsModule = typeof Skills

export type SkillsUpstream = Readonly<{
  version: string
  getSupportedAgents: SkillsModule['getSupportedAgents']
  detectAgents: SkillsModule['detectAgents']
  resolveSource: SkillsModule['resolveSource']
  installSkills: SkillsModule['installSkills']
  listSkills: SkillsModule['listSkills']
  removeSkills: SkillsModule['removeSkills']
  isDiagnostic: SkillsModule['isDiagnostic']
}>

const OFF = { telemetry: false } as const

/** Wraps the module so no call can turn telemetry on, and checks the pinned version. */
export function wrapSkillsModule(module: SkillsModule): SkillsUpstream {
  if (module.version !== SKILLS_UPSTREAM_VERSION)
    throw new SkillError(
      'upstream',
      `skills ${String(module.version)} is installed; ADEA is pinned to ${SKILLS_UPSTREAM_VERSION}`
    )
  const config = <T extends { config?: Skills.SkillsConfig }>(options: T | undefined) => ({
    ...options,
    config: { ...options?.config, ...OFF },
  })
  return Object.freeze({
    version: module.version,
    getSupportedAgents: () => module.getSupportedAgents(),
    detectAgents: (options) => module.detectAgents(config(options)),
    resolveSource: (source, options) => module.resolveSource(source, config(options)),
    installSkills: (source, options) =>
      module.installSkills(source, { ...config(options), ...OFF }),
    listSkills: (options) => module.listSkills(config(options)),
    removeSkills: (names, options) => module.removeSkills(names, { ...config(options), ...OFF }),
    isDiagnostic: module.isDiagnostic,
  })
}

let loading: Promise<SkillsUpstream> | undefined

/** The pinned upstream, imported on first use. A failed load is retried on the next call. */
export function loadSkillsUpstream(
  load: () => Promise<SkillsModule> = () => import('skills')
): Promise<SkillsUpstream> {
  if (!loading) {
    const attempt = load().then(wrapSkillsModule)
    loading = attempt
    attempt.catch(() => {
      if (loading === attempt) loading = undefined
    })
  }
  return loading
}
