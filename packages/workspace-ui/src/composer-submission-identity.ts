type Submission = {
  channelId: string
  bodyText: string
  artifactIds: readonly string[]
  mentions: readonly unknown[]
  submissionContext?: string
}

/**
 * Retains a retry key for each conversation's current local submission; it grants no execution
 * authority. Keyed by conversation, so sending in one never costs another its retry.
 */
export function createComposerSubmissionIdentity(createKey: () => string) {
  const retained = new Map<string, Readonly<{ signature: string; key: string }>>()
  return {
    key(input: Submission) {
      const signature = JSON.stringify(input)
      const current = retained.get(input.channelId)
      if (current?.signature === signature) return current.key
      const key = createKey()
      retained.set(input.channelId, { signature, key })
      return key
    },
    /** The key `input` was already sent with, so sending the same again reuses it. */
    retain(input: Submission, key: string) {
      retained.set(input.channelId, { signature: JSON.stringify(input), key })
    },
    /** Forgets a conversation's key, or every one; given `key`, only while it is still the retained one. */
    reset(channelId?: string, key?: string) {
      if (channelId === undefined) retained.clear()
      else if (key === undefined || retained.get(channelId)?.key === key) retained.delete(channelId)
    },
  }
}
