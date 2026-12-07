/*
 * Dev view setup (adea#333-#335): `@adea-ai/workspace-ui/dev-onboarding`.
 */
export { DevOnboarding, type DevOnboardingProps } from './dev-onboarding'
export { noteDevProjects } from './progress'
export { settingsLocalExecution } from './local-execution'
export { addProjectAdapter, type FirstProjectAdapter } from './first-project'
export type { AppearanceModePort } from './personalize-stage'
export {
  DEV_ONBOARDING_STORAGE_KEY,
  readDevOnboarding,
  showsDevOnboarding,
  type DevOnboardingState,
} from './model'
