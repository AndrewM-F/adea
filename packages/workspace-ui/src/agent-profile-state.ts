import type { AgentSummary } from '@adea-ai/types'

const AVAILABLE_NOTICE = 'The selected profile version is configured.'
const UNAVAILABLE_NOTICE =
  'Profile check unavailable. Refresh to retry; the selected version is unchanged.'
const MISSING_NOTICE =
  'This profile version is missing. Choose an approved, compatible version in Customize.'
const DEPRECATED_NOTICE =
  'This profile version is deprecated. Choose an approved, compatible version in Customize.'

export function agentProfileStateNotice(profile: AgentSummary['profile']): string {
  if (profile.state === 'available') return AVAILABLE_NOTICE
  if (profile.state === 'unavailable') return UNAVAILABLE_NOTICE
  if (profile.state === 'missing') return MISSING_NOTICE
  if (profile.state === 'deprecated') return DEPRECATED_NOTICE
  return `This profile version is ${profile.state}. Choose an approved, compatible version in Customize.`
}
