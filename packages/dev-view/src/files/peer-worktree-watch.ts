import type { DevReply, GitWatchSnapshot, Scope } from '@adea-ai/types/dev-runtime'

import type { DevGitStatusInvalidated, DevRuntimeService } from '../platform'
import { executeOperation, type WorktreeContext } from './worktree-context'

const PEER_WATCH_INTERVAL_MS = 2_000
const PEER_WATCH_RETRY_MS = 15_000

/** Asks a paired machine every two seconds whether a checkout changed: it pushes no events here. */
export function watchPeerWorktree(
  runtime: DevRuntimeService,
  scope: Scope,
  context: WorktreeContext,
  invalidate: (event: DevGitStatusInvalidated) => void,
  refence: () => void
): () => void {
  const { worktreeId, generation } = context
  let active = true
  let timer: ReturnType<typeof setTimeout> | undefined
  let previous: GitWatchSnapshot | undefined
  async function poll() {
    let delay = PEER_WATCH_INTERVAL_MS
    try {
      const snapshot = await executeOperation<GitWatchSnapshot>(
        runtime,
        scope,
        'dev.git.watch',
        { worktreeId },
        { kind: 'worktree', id: worktreeId, generation }
      )
      if (!active || snapshot.worktreeId !== worktreeId || snapshot.generation !== generation)
        return
      if (snapshot.mode === 'stopped') return
      if (snapshot.mode === 'degraded') delay = PEER_WATCH_RETRY_MS
      // The host can restart and report a lower revision for the same worktree generation.
      if (
        snapshot.revision !== (previous?.revision ?? 0) ||
        (previous && previous.watcherId !== snapshot.watcherId)
      ) {
        invalidate({
          worktreeId,
          generation,
          revision: snapshot.revision,
          reason: 'tree_changed',
          directories: 'all',
        })
      }
      previous = snapshot
    } catch (failure) {
      if (!active) return
      const reply = failure as Extract<DevReply, { ok: false }> | undefined
      if (reply?.error?.code === 'stale_generation') {
        timer = setTimeout(refence, PEER_WATCH_INTERVAL_MS)
        return
      }
      if (reply?.error && !reply.error.retryable) return
      delay = PEER_WATCH_RETRY_MS
    }
    if (active) timer = setTimeout(() => void poll(), delay)
  }
  void poll()
  return () => {
    active = false
    if (timer !== undefined) clearTimeout(timer)
  }
}
