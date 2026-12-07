/*
 * The setup's progress as the rest of the app sees it: a project listed finishes it, and discovery
 * names what was skipped. Small, so the Dev view can report its projects without loading the setup.
 */
import { notifyInfo } from '@adea-ai/app-ui/lib/notify'

import {
  discoveryText,
  finishDevOnboarding,
  readDevOnboarding,
  writeDevOnboarding,
  type DevOnboardingState,
} from './model'

type SetupStorage = Pick<Storage, 'getItem' | 'setItem'>

/**
 * A project was listed: a setup in progress (or waiting on its project picker) is finished, and
 * discovery names the stages that were skipped. A person who already had projects before the
 * setup shipped never sees it.
 */
export function noteDevProjects(count: number, storage?: SetupStorage): void {
  if (count === 0) return
  const state = readDevOnboarding(storage)
  if (state.status === 'completed' || state.status === 'dismissed') return
  const finished = finishDevOnboarding(state)
  writeDevOnboarding(finished, storage)
  if (state.status !== 'new') announceDevDiscovery(finished)
}

/** Once the setup is over, the skipped stages and where to find them, said once. */
export function announceDevDiscovery(state: DevOnboardingState): void {
  const text = discoveryText(state)
  if (text) notifyInfo('Dev view is ready', { description: text, key: 'dev-onboarding' })
}
