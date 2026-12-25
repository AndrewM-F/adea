// The person's Pi Roam chats as Adea's own encrypted copies read them: the Home backup file and the
// synced session history. Roam's backup folder is not used for either, because it can be read by
// anyone who opens the folder. Only the words people and the agent said come out; tool results,
// thinking and logins stay in Roam.

export type RoamChat = Readonly<{
  /** Roam's own session id. */
  id: string
  title: string
  /** ISO times. */
  createdAt: string
  updatedAt: string
}>

/** One thing said, by its place in the conversation. */
export type RoamExcerpt = Readonly<{
  entry: number
  role: 'user' | 'assistant' | 'compaction' | 'handoff'
  text: string
  /** Epoch milliseconds. */
  at?: number
}>

export type RoamHistoryAccess = Readonly<{
  /** The chats of this Adea workspace on this machine, also while Roam is off. */
  chats(workspaceId: string): Promise<readonly RoamChat[]>
  /** What the bridge's `context.transcript` answers; fails while Roam is off. */
  transcript(
    chatId: string,
    after: number
  ): Promise<Readonly<{ excerpts: readonly RoamExcerpt[]; next: number; more: boolean }>>
}>

/**
 * What was said after `after`. Reads on past stretches where nobody said anything (tool work), so an
 * empty answer always means the end.
 */
export async function roamSaid(roam: RoamHistoryAccess, chatId: string, after: number) {
  let from = after
  for (;;) {
    const page = await roam.transcript(chatId, from)
    if (page.more && page.next <= from) throw new Error('ROAM_TRANSCRIPT_ORDER')
    const said = page.excerpts.filter((excerpt) => excerpt.text !== '')
    if (said.length > 0 || !page.more) return { said, next: page.next, more: page.more }
    from = page.next
  }
}

/** The desktop's own Roam session (local-agent/roam-routes.ts `RoamSession`), as far as reading needs. */
type RoamCalls = Readonly<{
  call(
    op: string,
    input: unknown,
    signal: AbortSignal
  ): Promise<Readonly<{ ok: unknown }> | Readonly<{ error: Readonly<{ code: string }> }>>
}>

const TRANSCRIPT_MS = 30_000

/** @public Started by the desktop's Roam owner: its chats as the encrypted copies read them. */
export function roamHistoryOf(
  roam: () => RoamCalls | undefined,
  chats: RoamHistoryAccess['chats']
): RoamHistoryAccess {
  return {
    chats,
    async transcript(chatId, after) {
      const session = roam()
      if (!session) throw new Error('ROAM_OFF')
      const signal = AbortSignal.timeout(TRANSCRIPT_MS)
      const answer = await session.call('context.transcript', { session: chatId, after }, signal)
      if ('error' in answer) throw new Error(`ROAM_${answer.error.code.toUpperCase()}`)
      return answer.ok as Awaited<ReturnType<RoamHistoryAccess['transcript']>>
    },
  }
}
