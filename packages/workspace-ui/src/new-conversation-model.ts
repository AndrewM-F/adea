import type { ApiModelChoice, ApiModelFundingSource } from '@adea-ai/api-client/model-connections'
import type { AgentSummary } from '@adea-ai/types'

/** The composer's channel id until the conversation exists; it also names the draft. */
export const NEW_CONVERSATION_DRAFT = 'new-conversation'

/** The prompts offered under an empty New conversation; choosing one fills the composer. */
export const NEW_CONVERSATION_SUGGESTIONS = [
  'Review my open pull requests',
  'Plan the next milestone',
  'Summarize what ran overnight',
] as const

const TITLE_LIMIT = 60

/**
 * A new conversation is named from its first message: the first line, trimmed and shortened on a word
 * boundary. It can be renamed later like any other conversation.
 */
export function newConversationTitle(bodyText: string): string {
  const line =
    bodyText
      .split('\n')
      .map((part) => part.trim())
      .find(Boolean) ?? ''
  const flat = line.replace(/\s+/g, ' ')
  if (!flat) return 'New conversation'
  if (flat.length <= TITLE_LIMIT) return flat
  const cut = flat.slice(0, TITLE_LIMIT - 1)
  const space = cut.lastIndexOf(' ')
  return `${(space > TITLE_LIMIT / 2 ? cut.slice(0, space) : cut).trimEnd()}…`
}

/** Who a new conversation can be with: active Agents, the workspace lead first. */
export function newConversationAgents(agents: readonly AgentSummary[]): readonly AgentSummary[] {
  return agents
    .filter((agent) => agent.lifecycleState === 'active')
    .toSorted(
      (left, right) =>
        Number(right.isWorkspaceLead === true) - Number(left.isWorkspaceLead === true)
    )
}

/** A model choice as one menu id, so a radio group can hold it. */
export function modelChoiceId(choice: ApiModelChoice): string {
  return `${choice.connectionRef}::${choice.providerModel}`
}

const fundingLabels: Readonly<Record<ApiModelFundingSource, string>> = {
  byo_api: 'Your API key',
  external_subscription: 'Your subscription',
  hq_managed: 'ADEA managed',
}

/** Who pays, as far as it is known before the first turn: the chosen model's funding, or the default. */
export function payerLabel(funding: ApiModelFundingSource | undefined): string {
  return funding ? fundingLabels[funding] : 'Workspace default'
}

/**
 * The new-conversation draft after a topic start settles: cleared only when the start returned a
 * conversation in the workspace it began in and the draft still holds the text that was sent.
 * A start that lost its workspace (`created` false) or text typed since is left alone.
 */
export function newConversationDraftAfterStart(
  created: boolean,
  currentDraft: string,
  sentBodyText: string
): string | undefined {
  return created && currentDraft.trim() === sentBodyText ? '' : undefined
}
