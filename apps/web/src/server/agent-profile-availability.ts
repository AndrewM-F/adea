/**
 * Response-local checks. Profile state is never persisted as an Agent pin mutation. A first-party
 * Agent also says it keeps memory: the person's own, served by the memory routes.
 */
import { isDeviceLeadProfilePin, type AgentProfileState, type AgentSummary } from '@adea-ai/types'
import { isAgentProfilePin } from './agent-profile-request'

/**
 * Each Agent's profile state for this response. The device Pi host publishes the built-in lead
 * pin; no served Control Plane holds a workspace profile catalog, so any other well-formed pin is
 * unavailable and a malformed one is incompatible.
 */
export function withAgentProfileAvailability(
  agents: readonly AgentSummary[],
  now: number
): AgentSummary[] {
  const checkedAt = new Date(now).toISOString()
  return agents.map((agent) => {
    const pin = { profileId: agent.profile.id, profileVersion: agent.profile.version }
    const state: AgentProfileState = isDeviceLeadProfilePin(pin)
      ? 'available'
      : isAgentProfilePin(pin)
        ? 'unavailable'
        : 'incompatible'
    return {
      ...agent,
      // Each person's memory of a first-party Agent is kept here, sealed (adea#440).
      ...(agent.external ? {} : { keepsMemory: true }),
      profile: Object.freeze({ ...agent.profile, state, checkedAt }),
    }
  })
}
