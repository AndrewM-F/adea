type RetainedKey = Readonly<{ signature: string; key: string }>

type Submission = {
  channelId: string
  bodyText: string
  artifactIds: readonly string[]
  mentions: readonly unknown[]
  submissionContext?: string
}

/**
 * Retains a retry key for each conversation's current local submission; it grants no execution
 * authority. Keyed by conversation, so sending in one never costs another its retry. Keys live as long
 * as `retained` does.
 */
export function createComposerSubmissionIdentity(
  createKey: () => string,
  retained: Readonly<{
    get(channelId: string): RetainedKey | undefined
    set(channelId: string, value: RetainedKey): unknown
    delete(channelId: string): unknown
    clear?(): void
  }> = new Map<string, RetainedKey>()
) {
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
      if (channelId === undefined) retained.clear?.()
      else if (key === undefined || retained.get(channelId)?.key === key) retained.delete(channelId)
    },
  }
}

/**
 * The server has a message under this key: an earlier send arrived and its answer did not. After a
 * restart the text is sealed anew, so the server cannot answer with that message and refuses it.
 */
export function alreadyPosted(error: unknown): boolean {
  const { status, message } = (error ?? {}) as { status?: unknown; message?: unknown }
  return status === 409 && message === 'Message idempotency conflict'
}
