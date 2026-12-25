/**
 * Retains a retry key for each conversation's current local submission; it grants no execution
 * authority. A send in another conversation leaves an unacknowledged one its key.
 */
export function createComposerSubmissionIdentity(createKey: () => string) {
  const retained = new Map<string, Readonly<{ signature: string; key: string }>>()
  return {
    key(input: {
      channelId: string
      bodyText: string
      artifactIds: readonly string[]
      mentions: readonly unknown[]
      submissionContext?: string
    }) {
      const signature = JSON.stringify(input)
      const current = retained.get(input.channelId)
      if (current?.signature === signature) return current.key
      const key = createKey()
      retained.set(input.channelId, { signature, key })
      return key
    },
    reset(channelId?: string) {
      if (channelId === undefined) retained.clear()
      else retained.delete(channelId)
    },
  }
}
