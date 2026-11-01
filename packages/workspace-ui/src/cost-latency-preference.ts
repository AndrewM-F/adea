import { COST_LATENCY_PREFERENCES, type CostLatencyPreference } from './lead-model-ranking'

/**
 * The person's Cost, Balanced or Latency preference (adea-ai/control-plane#558), kept on this
 * device so Agent view's pickers and Dev view's Resolve & launch ask the Control Plane the same
 * thing. Anything stored that is not one of the three is ignored: the default is Balanced.
 */
export const COST_LATENCY_PREFERENCE_STORAGE_KEY = 'adea:cost-latency-preference:v1'

type PreferenceStorage = Pick<Storage, 'getItem' | 'setItem'>

function browserStorage(): PreferenceStorage | undefined {
  try {
    return globalThis.localStorage
  } catch {
    return undefined
  }
}

export function readCostLatencyPreference(
  storage: PreferenceStorage | undefined = browserStorage()
): CostLatencyPreference {
  try {
    const stored = storage?.getItem(COST_LATENCY_PREFERENCE_STORAGE_KEY)
    return COST_LATENCY_PREFERENCES.find(({ value }) => value === stored)?.value ?? 'balanced'
  } catch {
    return 'balanced'
  }
}

export function writeCostLatencyPreference(
  preference: CostLatencyPreference,
  storage: PreferenceStorage | undefined = browserStorage()
): void {
  try {
    storage?.setItem(COST_LATENCY_PREFERENCE_STORAGE_KEY, preference)
  } catch {
    // The choice still applies to this session; it just is not remembered.
  }
}
