/** SHA-256 hex of a token or claim, which is all the relay keeps of either. */
export async function sha256Hex(text: string): Promise<string> {
  const digest = new Uint8Array(
    await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))
  )
  return [...digest].map((byte) => byte.toString(16).padStart(2, '0')).join('')
}

/**
 * The provider-neutral reference of a chat, the same one the Pi host keys its session on (#386):
 * `conv_` and the SHA-256 of the workspace and channel.
 */
export async function externalAgentConversationRef(
  workspaceId: string,
  channelId: string
): Promise<string> {
  return `conv_${await sha256Hex(`adea-conversation:${workspaceId}:${channelId}`)}`
}

/**
 * What a group is to one of its agents (#388): the group and the agent together, so it is never one
 * of the agent's direct chats and never another agent's conversation in the same group.
 */
export function externalAgentGroupConversationRef(
  workspaceId: string,
  channelId: string,
  agentId: string
): Promise<string> {
  return externalAgentConversationRef(workspaceId, `${channelId}:${agentId}`)
}

/** The delivery key of one group message handed to one agent in a signed-in workspace. */
export function externalAgentGroupDeliveryKey(messageId: string, agentId: string): string {
  return `group:${messageId}:${agentId}`
}

/**
 * What a linked agent is called until it has a name: its provider's word for it. An agent still
 * called this takes the name its person gave it with the provider, once it says it.
 */
export const EXTERNAL_AGENT_DEFAULT_NAMES = /* @__PURE__ */ Object.freeze({
  grok_bot: 'Grok Bot',
  openai_dot: 'OpenAI dot',
} as const)

const REPORTED_NAME_MAX = 80
/** Answers that say there is no name, and the products' own names. */
const NOT_A_NAME =
  /^(?:none|no name|unnamed|unknown|n\/?a|null|undefined|your name|(?:my |the |openai |chatgpt )?dot|(?:my )?(?:grok )?bot|grok|chatgpt|adea|assistant)$/i

/**
 * The name in an agent's answer to a check, which asks for `Name: <name>`; undefined when it says
 * none. It is text from outside, shown as the agent's name: one short line without control or
 * direction characters.
 */
export function reportedAgentName(answer: string): string | undefined {
  const said = /^[\s*_>"'`-]*name[*_]*\s*:(.*)$/im.exec(answer)?.[1]
  if (said === undefined) return undefined
  const name = said
    .replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, '')
    .replace(/\s+/g, ' ')
    .replace(/^[\s*_"'`“”‘’<]+|[\s*_"'`“”‘’>]+$/g, '')
  if (!name || name.length > REPORTED_NAME_MAX || NOT_A_NAME.test(name.replace(/\.$/, '')))
    return undefined
  // A connection key or a message's claim is never a name.
  return /xa[a-z]_/.test(name) ? undefined : name
}
