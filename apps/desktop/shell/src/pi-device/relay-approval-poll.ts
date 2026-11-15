type ApprovalResult = Readonly<{ approved: number; declined: number }> | 'not_primary' | 'refused'

/** Bounds idle cloud traffic without caching session or membership authority. */
export function createRelayApprovalPoll(
  input: Readonly<{
    run: () => Promise<ApprovalResult>
    blocked?: () => boolean
    now?: () => number
  }>
) {
  const now = input.now ?? Date.now
  let delay = 5_000
  let next = 0
  let busy = false
  let stopped = false
  return {
    async tick() {
      if (stopped || busy || input.blocked?.() || now() < next) return
      busy = true
      try {
        const result = await input.run()
        delay =
          typeof result === 'object' && result.approved + result.declined > 0
            ? 5_000
            : Math.min(delay * 2, 30_000)
      } catch {
        delay = Math.min(delay * 2, 30_000)
      } finally {
        next = now() + delay
        busy = false
      }
    },
    stop() {
      stopped = true
    },
  }
}
