import type { AgentSummary } from '@adea-ai/types'

export function agentProfileStateNotice(profile: AgentSummary['profile']): string {
  if (profile.state === 'available') return 'The selected profile version is configured.'
  if (profile.state === 'unavailable')
    return 'Profile check unavailable. Refresh to retry; the selected version is unchanged.'
  return `This profile version is ${profile.state}. Choose an approved, compatible version in Customize.`
}
