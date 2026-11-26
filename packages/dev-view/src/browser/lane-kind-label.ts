/*
 * The designed display label for each browser lane kind. The wire kind is an
 * implementation identifier and never reaches a surface as raw text — the
 * lanes list and the floating mini preview project it through this map.
 */
import type { BrowserLane } from '@adea-ai/types/dev-runtime'

export const LANE_KIND_LABEL: Record<BrowserLane['kind'], string> = {
  human_embedded: 'Human · embedded',
  task_owned: 'Task-owned agent',
  user_context: 'User context · external',
}

/**
 * The lane kinds the pane offers to create. The packaged shell exposes no CDP handle for a
 * human-embedded lane, so creating one always fails; the pane does not offer it.
 */
export const CREATABLE_LANE_KINDS = [
  'task_owned',
  'user_context',
] as const satisfies readonly BrowserLane['kind'][]

/** Every lane kind the pane can name, in the order the lanes panel offers them. */
export const LANE_KINDS = [
  'task_owned',
  'user_context',
  'human_embedded',
] as const satisfies readonly BrowserLane['kind'][]
