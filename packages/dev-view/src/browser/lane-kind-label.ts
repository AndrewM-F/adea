/*
 * The designed display labels for a browser lane: its kind, its state and who controls it. The
 * wire values are implementation identifiers and never reach a surface as raw text; the lanes
 * list and the floating mini preview project them through these maps.
 */
import type { BrowserLane } from '@adea-ai/types/dev-runtime'

export const LANE_KIND_LABEL: Record<BrowserLane['kind'], string> = {
  human_embedded: 'Human · embedded',
  task_owned: 'Task-owned agent',
  user_context: 'User context · external',
}

export const LANE_STATE_LABEL: Record<BrowserLane['state'], string> = {
  provisioning: 'Starting',
  ready: 'Ready',
  navigating: 'Loading',
  suspended: 'Paused',
  closing: 'Closing',
  closed: 'Closed',
  crashed: 'Crashed',
  recovering: 'Recovering',
}

export const LANE_CONTROL_LABEL: Record<BrowserLane['automationOwner'], string> = {
  none: 'Nobody in control',
  agent: 'Agent in control',
  human_takeover: 'You’re in control',
}

/** Every lane kind the pane can name, in the order the lanes panel offers them. */
export const LANE_KINDS = [
  'task_owned',
  'user_context',
  'human_embedded',
] as const satisfies readonly BrowserLane['kind'][]
