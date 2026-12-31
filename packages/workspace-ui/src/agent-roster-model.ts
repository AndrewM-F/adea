import type { AgentSummary } from '@adea-ai/types'

/** A provider card the roster can link, with the provider key it fills. */
export type LinkableProvider<P extends string = string> = Readonly<{
  provider: P
  name: string
  detail: string
}>

/**
 * Orders the roster in one pass: ADEA's own agents first, linked agents after,
 * each in the order the server returned. Also records which linkable providers
 * an answered link (ready) has already satisfied, so the provider cards do not
 * need another scan of the roster.
 */
export function projectAgentRoster<P extends Readonly<{ provider: string }>>(
  agents: readonly AgentSummary[],
  linkableProviders: readonly P[]
): Readonly<{ orderedAgents: readonly AgentSummary[]; linkedProviderMask: number }> {
  const orderedAgents: AgentSummary[] = []
  let externalAgents: AgentSummary[] | undefined
  let linkedProviderMask = 0
  const count = agents.length
  for (let index = 0; index < count; index++) {
    const agent = agents[index]!
    const external = agent.external
    if (!external) {
      orderedAgents.push(agent)
      continue
    }
    if (!externalAgents) externalAgents = []
    externalAgents.push(agent)
    if (external.state !== 'ready') continue
    for (let candidate = 0; candidate < linkableProviders.length; candidate++) {
      if (linkableProviders[candidate]!.provider === external.provider) {
        linkedProviderMask |= 1 << candidate
        break
      }
    }
  }
  if (externalAgents) {
    for (let index = 0; index < externalAgents.length; index++) {
      orderedAgents.push(externalAgents[index]!)
    }
  }
  return { orderedAgents, linkedProviderMask }
}

function sameProfile(previous: AgentSummary['profile'], next: AgentSummary['profile']): boolean {
  return (
    previous === next ||
    (previous.id === next.id &&
      previous.state === next.state &&
      previous.version === next.version &&
      previous.revision === next.revision &&
      previous.checkedAt === next.checkedAt)
  )
}

function sameExternal(previous: AgentSummary['external'], next: AgentSummary['external']): boolean {
  if (previous === next) return true
  if (!previous || !next) return false
  return (
    previous.provider === next.provider &&
    previous.state === next.state &&
    previous.webhookSet === next.webhookSet &&
    previous.sharedContext === next.sharedContext &&
    previous.groups === next.groups &&
    previous.ownerUserId === next.ownerUserId
  )
}

function sameMetadata(
  previous: Readonly<Record<string, string>>,
  next: Readonly<Record<string, string>>
): boolean {
  if (previous === next) return true
  let previousKeys = 0
  for (const key in previous) {
    if (!Object.hasOwn(previous, key)) continue
    previousKeys += 1
    if (!Object.hasOwn(next, key) || previous[key] !== next[key]) return false
  }
  let nextKeys = 0
  for (const key in next) {
    if (Object.hasOwn(next, key)) nextKeys += 1
  }
  return previousKeys === nextKeys
}

/**
 * Whether a refreshed AgentSummary is exactly what the roster row already shows.
 * A refetch returns new objects even when nothing changed; treating the new
 * object as a change makes every card re-run its bindings and status model.
 * Every field is compared: a row's item is also what its actions hand on, so a
 * field that changes without `updatedAt` (a profile pin, a profile check) must
 * still replace the item.
 */
export function sameAgentSummary(previous: AgentSummary, next: AgentSummary): boolean {
  if (previous === next) return true
  if (
    previous.id !== next.id ||
    previous.name !== next.name ||
    previous.roleSummary !== next.roleSummary ||
    previous.lifecycleState !== next.lifecycleState ||
    previous.isWorkspaceLead !== next.isWorkspaceLead ||
    previous.runsLeadTurns !== next.runsLeadTurns ||
    previous.keepsMemory !== next.keepsMemory ||
    previous.profileSettings !== next.profileSettings ||
    previous.modelProfileId !== next.modelProfileId ||
    previous.avatarRef !== next.avatarRef ||
    previous.characterRef !== next.characterRef ||
    previous.projectId !== next.projectId ||
    previous.revision !== next.revision ||
    previous.createdAt !== next.createdAt ||
    previous.updatedAt !== next.updatedAt ||
    previous.workspaceId !== next.workspaceId ||
    !sameProfile(previous.profile, next.profile) ||
    !sameExternal(previous.external, next.external) ||
    !sameMetadata(previous.presentationMetadata, next.presentationMetadata)
  ) {
    return false
  }
  return true
}
