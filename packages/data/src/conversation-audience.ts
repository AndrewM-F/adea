type QueryAnswer<T> = {
  readonly isSuccess: boolean
  readonly isRefetchError?: boolean
  readonly error?: unknown
  readonly data: T | undefined
}

/** The server's verdict that this reader may not see the data, unlike a failure to answer. */
function refused(error: unknown): boolean {
  const status =
    typeof error === 'object' && error !== null ? (error as { status?: unknown }).status : undefined
  return status === 401 || status === 403 || status === 404
}

/**
 * A query's data, kept through a background refresh that failed (a dropped connection, a server
 * error): what is on screen stays until a read answers. A first load that failed has no data, and
 * a refused read hides what it can no longer vouch for.
 */
export function keptData<T>(query: QueryAnswer<T>): T | undefined {
  return query.isSuccess || (query.isRefetchError && !refused(query.error)) ? query.data : undefined
}

/** A settled Solid resource may still hold a page from the previous audience. */
export function settledConversationPage<T extends { conversationAudienceEpoch?: number }>(
  query: QueryAnswer<T>,
  audienceEpoch: number
): T | undefined {
  const page = keptData(query)
  return page?.conversationAudienceEpoch === audienceEpoch ? page : undefined
}
