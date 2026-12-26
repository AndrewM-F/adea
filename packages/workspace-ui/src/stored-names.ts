import type { AgentHqApiClient } from '@adea-ai/api-client'
import { createEffect } from 'solid-js'

/** Long enough after the start that nothing on screen waits for it. */
const FIRST_MS = 2 * 60_000
/** Again while the app stays open: the last machine may have been updated since. */
const AGAIN_MS = 6 * 60 * 60_000

/**
 * On a computer, seals the names Adea stored before the workspace began to seal them, quietly and
 * once the workspace does (docs/specs/sealed-names.md, "Names from before"). What fails is tried
 * again at the next round; each record is either as it was or sealed.
 */
export function createStoredNameSealing(options: {
  client: Pick<AgentHqApiClient, 'sealStoredNames' | 'hasLocalAgent'>
  /** The signed-in workspace on a desktop; undefined where this device leaves it to others. */
  workspaceId: () => string | undefined
}): void {
  createEffect(options.workspaceId, (workspaceId) => {
    if (!workspaceId) return
    let timer: ReturnType<typeof setTimeout>
    let live = true
    const round = async () => {
      if (!options.client.hasLocalAgent(workspaceId))
        await options.client.sealStoredNames(workspaceId).catch(() => undefined)
      if (live) timer = setTimeout(round, AGAIN_MS)
    }
    timer = setTimeout(round, FIRST_MS)
    return () => {
      live = false
      clearTimeout(timer)
    }
  })
}
