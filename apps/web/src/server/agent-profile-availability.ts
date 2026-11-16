/** Response-local checks. Profile state is never persisted as an Agent pin mutation. */
import { isDeviceLeadProfilePin, type AgentProfileState, type AgentSummary } from '@adea-ai/types'
import { isAgentProfilePin } from './agent-profile-request'

/**
 * Each Agent's profile state for this response. The device Pi host publishes the built-in lead
 * pin; no served Control Plane holds a workspace profile catalog, so any other well-formed pin is
 * unavailable and a malformed one is incompatible.
 */
export function withAgentProfileAvailability(
  agents: readonly AgentSummary[],
  now: number = Date.now()
): AgentSummary[] {
  const checkedAt = new Date(now).toISOString()
  return agents.map((agent) => {
    const pin = { profileId: agent.profile.id, profileVersion: agent.profile.version }
    const state: AgentProfileState = isDeviceLeadProfilePin(pin)
      ? 'available'
      : isAgentProfilePin(pin)
        ? 'unavailable'
        : 'incompatible'
    return { ...agent, profile: Object.freeze({ ...agent.profile, state, checkedAt }) }
  })
}
