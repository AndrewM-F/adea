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
