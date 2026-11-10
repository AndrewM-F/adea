import { isDeviceLeadProfilePin, type AgentSummary } from '@adea-ai/types'

/** A Control Plane catalog id (`prf_…` / `pfv_…` ULID): an internal key, not a name. */
const CATALOG_ID = /^(?:prf|pfv)_[0-9A-HJKMNP-TV-Z]{26}$/

/**
 * The profile as a person reads it on an Agent card (#249). The built-in device lead is named; a
 * catalog pin has no name in the roster read, so it reads as a workspace profile at its revision.
 * A readable id (`general`, version `3`) is shown as it is. Raw catalog ids are never the label;
 * `agentProfileIds` keeps them for a diagnostics tooltip.
 */
export function agentProfileLabel(profile: AgentSummary['profile']): string {
  if (isDeviceLeadProfilePin({ profileId: profile.id, profileVersion: profile.version }))
    return 'Built-in Octy lead'
  if (CATALOG_ID.test(profile.id) || CATALOG_ID.test(profile.version))
    return profile.revision !== undefined
      ? `Workspace profile · revision ${profile.revision}`
      : 'Workspace profile'
  return `${profile.id} · ${profile.version}`
}

/** The raw pin, for a diagnostics detail only. */
export function agentProfileIds(profile: AgentSummary['profile']): string {
  return `${profile.id} · ${profile.version}`
}

export function agentProfileStateNotice(profile: AgentSummary['profile']): string {
  if (profile.state === 'available') return 'The selected profile version is configured.'
  if (profile.state === 'unavailable')
    return 'Profile check unavailable. Refresh to retry; the selected version is unchanged.'
  return `This profile version is ${profile.state}. Choose an approved, compatible version in Customize.`
}
