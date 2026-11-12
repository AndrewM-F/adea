import type { ApiCatalogItem } from '@adea-ai/api-client'
import { DEVICE_LEAD_PROFILE_PIN, isDeviceLeadProfilePin, type AgentSummary } from '@adea-ai/types'

/** One choice in the Agent profile dropdown: a pinned profile version, named for people. */
export type AgentProfileOption = Readonly<{
  value: string
  label: string
  detail: string
  profileId: string
  profileVersion: string
}>

const optionValue = (profileId: string, profileVersion: string) => `${profileId}|${profileVersion}`

/** The built-in Octy profile, always available on the user's machine. */
export const OCTY_PROFILE_OPTION: AgentProfileOption = Object.freeze({
  value: optionValue(DEVICE_LEAD_PROFILE_PIN.profileId, DEVICE_LEAD_PROFILE_PIN.profileVersion),
  label: 'Octy',
  detail: 'default',
  profileId: DEVICE_LEAD_PROFILE_PIN.profileId,
  profileVersion: DEVICE_LEAD_PROFILE_PIN.profileVersion,
})

/**
 * The profiles a new or customized Agent can pin: Octy first, then each catalog profile whose
 * latest version is published (approved). Drafts, deprecated and revoked versions are not offered.
 * An Agent's current pin that the list does not hold stays selectable, so opening Customize never
 * silently changes it.
 */
export function agentProfileOptions(
  items: readonly ApiCatalogItem[] | undefined,
  current?: AgentSummary['profile']
): readonly AgentProfileOption[] {
  const options: AgentProfileOption[] = [OCTY_PROFILE_OPTION]
  for (const item of items ?? []) {
    const version = item.latestVersion
    if (item.kind !== 'profile' || !version || version.lifecycle !== 'published') continue
    options.push({
      value: optionValue(item.id, version.versionId),
      label: item.displayName,
      detail: `v${version.version} · approved`,
      profileId: item.id,
      profileVersion: version.versionId,
    })
  }
  if (
    current &&
    !isDeviceLeadProfilePin({ profileId: current.id, profileVersion: current.version }) &&
    !options.some(
      (option) => option.profileId === current.id && option.profileVersion === current.version
    )
  )
    options.push({
      value: optionValue(current.id, current.version),
      label: 'Current profile',
      detail: current.state === 'available' ? 'pinned' : current.state,
      profileId: current.id,
      profileVersion: current.version,
    })
  return options
}

/** The option an Agent's current pin selects; the built-in profile matches any of its versions. */
export function selectedAgentProfileOption(
  options: readonly AgentProfileOption[],
  profile: AgentSummary['profile'] | undefined
): AgentProfileOption {
  if (!profile) return options[0] ?? OCTY_PROFILE_OPTION
  if (isDeviceLeadProfilePin({ profileId: profile.id, profileVersion: profile.version }))
    return OCTY_PROFILE_OPTION
  return (
    options.find(
      (option) => option.profileId === profile.id && option.profileVersion === profile.version
    ) ??
    options[0] ??
    OCTY_PROFILE_OPTION
  )
}

/**
 * The option a submitted profile value names, or nothing when the catalog no longer offers it.
 * Forms never fall back to another profile: a missing choice blocks the save.
 */
export function chosenAgentProfileOption(
  options: readonly AgentProfileOption[],
  value: FormDataEntryValue | null
): AgentProfileOption | undefined {
  return typeof value === 'string' ? options.find((option) => option.value === value) : undefined
}
