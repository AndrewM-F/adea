import type { ApiAgentModelProfile } from '@adea-ai/api-client'
import { DEVICE_LEAD_PROFILE_PIN, isDeviceLeadProfilePin, type AgentSummary } from '@adea-ai/types'

import { effortLabel, modelDisplayNameCached } from './agent-profile-model'

/** One choice in the Agent profile dropdown: a pinned profile version, named for people. */
export type AgentProfileOption = Readonly<{
  value: string
  label: string
  detail: string
  profileId: string
  profileVersion: string
  /**
   * Where a signed-in workspace keeps named model and effort profiles (#437): the one this option
   * picks, or null for the workspace default. Absent where none are kept.
   */
  modelProfileId?: string | null
  /** The Agent's named profile before its name is known; saving it changes nothing. */
  unread?: true
}>

/** The workspace's named profiles as last read, and whether that read is current. */
export type ModelProfileList = Readonly<{
  profiles: readonly ApiAgentModelProfile[]
  state: 'loading' | 'failed' | 'ready'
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
 * The profiles a new or customized Agent can pin: the built-in Octy profile. An Agent's current pin
 * on another profile stays selectable, so opening Customize never silently changes it. The named
 * profile it runs with (`modelProfileId`) stays selected while the list has not been read.
 */
export function agentProfileOptions(
  current?: AgentSummary['profile'],
  modelProfiles?: ModelProfileList,
  modelProfileId?: string
): readonly AgentProfileOption[] {
  const profileId = current?.id ?? DEVICE_LEAD_PROFILE_PIN.profileId
  const profileVersion = current?.version ?? DEVICE_LEAD_PROFILE_PIN.profileVersion
  const options: AgentProfileOption[] = [
    modelProfiles ? { ...OCTY_PROFILE_OPTION, modelProfileId: null } : OCTY_PROFILE_OPTION,
  ]
  let listedModelProfile = false
  if (modelProfiles) {
    for (const profile of modelProfiles.profiles) {
      options.push({
        profileId,
        profileVersion,
        value: `model:${profile.id}`,
        label: profile.name,
        detail: modelProfileDetail(profile),
        modelProfileId: profile.id,
      })
      if (modelProfileId && profile.id === modelProfileId) listedModelProfile = true
    }
    if (modelProfiles.state !== 'ready' && modelProfileId && !listedModelProfile)
      options.push({
        profileId,
        profileVersion,
        value: `model:${modelProfileId}`,
        label: modelProfiles.state === 'failed' ? 'Couldn’t load' : 'Loading…',
        detail: '',
        modelProfileId,
        unread: true,
      })
  }
  if (
    current &&
    !isDeviceLeadProfilePin({ profileId: current.id, profileVersion: current.version })
  )
    options.push({
      value: optionValue(current.id, current.version),
      label: 'Current profile',
      detail: current.state === 'available' ? 'pinned' : current.state,
      profileId: current.id,
      profileVersion: current.version,
      ...(modelProfiles ? { modelProfileId: null } : {}),
    })
  return options
}

// Named profiles repeat across every Agent's picker; their detail line depends only on the model
// and effort they name.
const profileDetailCache = new Map<string, Map<string, string>>()

/** What a named model profile runs: its model, and its effort when it sets one. */
export function modelProfileDetail(profile: ApiAgentModelProfile): string {
  const thinking = profile.thinkingLevel ?? ''
  const byThinking = profileDetailCache.get(profile.providerModel)
  const cached = byThinking?.get(thinking)
  if (cached !== undefined) return cached
  const model = modelDisplayNameCached(profile.providerModel)
  const detail = profile.thinkingLevel ? `${model} · ${effortLabel(profile.thinkingLevel)}` : model
  if (byThinking) byThinking.set(thinking, detail)
  else profileDetailCache.set(profile.providerModel, new Map([[thinking, detail]]))
  return detail
}

/**
 * The option an Agent's current pin selects; the built-in profile matches any of its versions. An
 * Agent that runs with a named model profile selects that profile.
 */
export function selectedAgentProfileOption(
  options: readonly AgentProfileOption[],
  profile: AgentSummary['profile'] | undefined,
  modelProfileId?: string
): AgentProfileOption {
  if (modelProfileId) {
    const named = options.find((option) => option.modelProfileId === modelProfileId)
    if (named) return named
  }
  if (!profile) return options[0] ?? OCTY_PROFILE_OPTION
  if (isDeviceLeadProfilePin({ profileId: profile.id, profileVersion: profile.version }))
    return (
      options.find((option) => option.value === OCTY_PROFILE_OPTION.value) ?? OCTY_PROFILE_OPTION
    )
  return (
    options.find(
      (option) =>
        // A named model profile keeps the Agent's pin, so its pin alone never means this Agent
        // runs with it.
        typeof option.modelProfileId !== 'string' &&
        option.profileId === profile.id &&
        option.profileVersion === profile.version
    ) ??
    options[0] ??
    OCTY_PROFILE_OPTION
  )
}

/**
 * The option a submitted profile value names, or nothing when the list no longer offers it.
 * Forms never fall back to another profile: a missing choice blocks the save.
 */
export function chosenAgentProfileOption(
  options: readonly AgentProfileOption[],
  value: FormDataEntryValue | null
): AgentProfileOption | undefined {
  return typeof value === 'string' ? options.find((option) => option.value === value) : undefined
}
