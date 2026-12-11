/**
 * Every built-in app, in their default App Library order, then the ones that are part of the frame. Adding an app is one folder here plus
 * one line below; the rail, App Library, settings and palette pick it up from the registry.
 */
import type { AppDefinition } from '@adea-ai/app-sdk/define'
import { registerApps, registeredAppsSnapshot } from '@adea-ai/app-sdk/registry'

import { agentApp } from './agent/app'
import { devApp } from './dev/app'
import { homeApp } from './home/app'
import { kanbanApp } from './kanban/app'
import { libraryApp } from './library/app'
import { settingsApp } from './settings/app'
import { sourceControlApp } from './source-control/app'
import { usageApp } from './usage/app'
import { virtualApp } from './virtual/app'

export const builtInApps: readonly AppDefinition[] = Object.freeze([
  virtualApp,
  agentApp,
  devApp,
  kanbanApp,
  sourceControlApp,
  usageApp,
  // Part of the frame: never in the rail or the App Library.
  homeApp,
  libraryApp,
  settingsApp,
])

/** Registers the built-in apps once; later calls do nothing. */
export function registerBuiltInApps(): void {
  if (registeredAppsSnapshot().some((app) => app.origin === 'built-in')) return
  registerApps(builtInApps, 'built-in')
}
