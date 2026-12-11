/**
 * The one list of apps the shell knows. Built-in apps register at start (`@adea-ai/apps`);
 * installed apps register when the App Library loads them and leave when they are uninstalled.
 * Everything that lists apps (rail, App Library, settings, command palette) reads from here, so a
 * new app needs no edits anywhere else.
 */
import { createSignal } from 'solid-js'

import type { AppDefinition, AppOrigin } from './define'

export type RegisteredApp = AppDefinition & Readonly<{ origin: AppOrigin }>

const [apps, setApps] = createSignal<readonly RegisteredApp[]>([], { equals: false })

/** Every registered app, built-in first in registration order, then installed ones. Reactive. */
export function registeredApps(): readonly RegisteredApp[] {
  return apps()
}

/** Untracked snapshot for non-reactive callers (preference migrations, tests). */
export function registeredAppsSnapshot(): readonly RegisteredApp[] {
  return current
}

let current: readonly RegisteredApp[] = []

function publish(next: readonly RegisteredApp[]): void {
  current = Object.freeze(next)
  setApps(current)
}

export function findApp(id: string): RegisteredApp | undefined {
  return current.find((app) => app.id === id)
}

/**
 * Registers apps. An id registers once: a second registration replaces the first only when both
 * are installed apps (an update). A built-in id can never be taken by an installed app.
 */
export function registerApps(definitions: readonly AppDefinition[], origin: AppOrigin): void {
  let next = [...current]
  for (const definition of definitions) {
    const existing = next.find((app) => app.id === definition.id)
    if (existing && (existing.origin === 'built-in' || origin === 'built-in')) {
      if (existing.origin === 'built-in' && origin === 'built-in') continue
      throw new Error(`app ${definition.id} is already registered`)
    }
    next = next.filter((app) => app.id !== definition.id)
    next.push(Object.freeze({ ...definition, origin }))
  }
  publish(
    next.toSorted((left, right) =>
      left.origin === right.origin ? 0 : left.origin === 'built-in' ? -1 : 1
    )
  )
}

export function unregisterApp(id: string): void {
  const app = findApp(id)
  if (!app || app.origin === 'built-in') return
  publish(current.filter((candidate) => candidate.id !== id))
}

/** Tests only: start from an empty registry. */
export function resetAppRegistryForTests(): void {
  publish([])
}
