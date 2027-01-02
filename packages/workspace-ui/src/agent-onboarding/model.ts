/*
 * Agent view setup: where it is and how it resumes. Five stages: Welcome, Providers, Model, Apps,
 * First conversation.
 *
 * Only progress lives here, on this device. What is connected and which model is chosen is read
 * from Roam, and every choice is stored by its own owner as it is made, so a step done anywhere
 * (Home, Settings, another window) counts as done here too.
 */
import { browserStorage } from '@adea-ai/state/persisted-storage'
import type { RoamSetupStatus } from '@adea-ai/types/roam/setup'

import { nextSetupStep } from '../roam/setup-state'

export const AGENT_ONBOARDING_STAGES = [
  'welcome',
  'providers',
  'model',
  'apps',
  'conversation',
] as const
export type AgentOnboardingStage = (typeof AGENT_ONBOARDING_STAGES)[number]

/**
 * - `new`: never opened. It opens by itself only while something agents need is missing.
 * - `in_progress`: opened and left somewhere; it resumes at `stage`.
 * - `completed`: finished, or never needed. `dismissed`: the person skipped the whole setup.
 */
const STATUSES = ['new', 'in_progress', 'completed', 'dismissed'] as const
export type AgentOnboardingStatus = (typeof STATUSES)[number]

export type AgentOnboardingState = Readonly<{
  version: 1
  status: AgentOnboardingStatus
  stage: AgentOnboardingStage
}>

export const AGENT_ONBOARDING_STORAGE_KEY = 'adea.agent-onboarding.v1'

export const initialAgentOnboarding: AgentOnboardingState = Object.freeze<AgentOnboardingState>({
  version: 1,
  status: 'new',
  stage: 'welcome',
})

/** Reads a stored record; anything unreadable is a fresh setup, never an error. */
export function parseAgentOnboarding(raw: string | null | undefined): AgentOnboardingState {
  try {
    const value = JSON.parse(raw ?? 'null') as Record<string, unknown> | null
    if (value?.version !== 1) return initialAgentOnboarding
    return {
      version: 1,
      status: STATUSES.find((each) => each === value.status) ?? 'new',
      stage: AGENT_ONBOARDING_STAGES.find((each) => each === value.stage) ?? 'welcome',
    }
  } catch {
    return initialAgentOnboarding
  }
}

export type SetupStorage = Pick<Storage, 'getItem' | 'setItem'>

export function readAgentOnboarding(
  storage: SetupStorage | undefined = browserStorage()
): AgentOnboardingState {
  try {
    return parseAgentOnboarding(storage?.getItem(AGENT_ONBOARDING_STORAGE_KEY))
  } catch {
    return initialAgentOnboarding
  }
}

export function writeAgentOnboarding(
  state: AgentOnboardingState,
  storage: SetupStorage | undefined = browserStorage()
): void {
  try {
    storage?.setItem(AGENT_ONBOARDING_STORAGE_KEY, JSON.stringify(state))
  } catch {
    // Blocked storage: the setup still works for this window; it starts over next time.
  }
}

const moved = (state: AgentOnboardingState, by: 1 | -1): AgentOnboardingState => ({
  ...state,
  status: 'in_progress',
  stage: AGENT_ONBOARDING_STAGES[AGENT_ONBOARDING_STAGES.indexOf(state.stage) + by] ?? state.stage,
})

export const advanceAgentOnboarding = (state: AgentOnboardingState) => moved(state, 1)
export const backAgentOnboarding = (state: AgentOnboardingState) => moved(state, -1)

/** Opens it where it was left; a new one starts at Welcome. */
export const openAgentOnboarding = (state: AgentOnboardingState): AgentOnboardingState => ({
  ...state,
  status: 'in_progress',
})
export const dismissAgentOnboarding = (state: AgentOnboardingState): AgentOnboardingState => ({
  ...state,
  status: 'dismissed',
})
export const finishAgentOnboarding = (state: AgentOnboardingState): AgentOnboardingState => ({
  ...state,
  status: 'completed',
})

/** Whether agents can't answer yet because a provider or a model is missing. */
export const agentsNeedSetup = (status: RoamSetupStatus): boolean => {
  const step = nextSetupStep(status)
  return step === 'provider' || step === 'model'
}

/** Whether the setup may open by itself: not for somebody who can't change it here, and not for a
 * person who skipped setting up on Home or on another device. */
export const offersAgentSetup = (status: RoamSetupStatus): boolean =>
  agentsNeedSetup(status) && status.modelEditable && status.tour?.finished === false
