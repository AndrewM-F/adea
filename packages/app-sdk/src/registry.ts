/**
 * The one list of apps the shell knows. Built-in apps register at start (`@adea-ai/apps`);
 * installed apps register when the App Library loads them and leave when they are uninstalled.
 * Everything that lists apps (rail, App Library, settings) reads from here, so a
 * new app needs no edits anywhere else.
 */
import { createSignal } from 'solid-js'

import { guardedIcon } from './app-icon'
import type { ComponentNode, ComponentSlot, FileIconMaps } from './component-tree'
import type {
  AppCommand,
  AppDefinition,
  AppIcon,
  AppOrigin,
  AppSettingsPage,
  AppWidget,
} from './define'

export type RegisteredApp = AppDefinition & Readonly<{ origin: AppOrigin }>

const [apps, setApps] = createSignal<readonly RegisteredApp[]>([], { equals: false })

/**
 * Every registered app, built-in first in registration order, then installed ones. Reactive, and
 * current at once: Solid applies signal writes on its next flush, so the signal is read for
 * tracking and the published list returned, for code that reads it right after a registration.
 */
export function registeredApps(): readonly RegisteredApp[] {
  apps()
  return current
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

const guardIcon = <Item extends { icon: AppIcon }>(item: Item): Item => ({
  ...item,
  icon: guardedIcon(item.icon),
})

function withGuardedIcons(definition: AppDefinition): AppDefinition {
  return {
    ...guardIcon(definition),
    ...(definition.railIcon ? { railIcon: guardedIcon(definition.railIcon) } : {}),
    ...(definition.widgets ? { widgets: definition.widgets.map(guardIcon) } : {}),
    ...(definition.settingsPages ? { settingsPages: definition.settingsPages.map(guardIcon) } : {}),
  }
}

/**
 * Registers apps. An id registers once: a second registration replaces the first only when both
 * are installed apps (an update). A built-in id can never be taken by an installed app. Apps go
 * last, or ahead of the first of `before`: apps that load side by side finish in any order.
 */
export function registerApps(
  definitions: readonly AppDefinition[],
  origin: AppOrigin,
  options: Readonly<{ before?: readonly string[] }> = {}
): void {
  let next = [...current]
  for (const definition of definitions) {
    const existing = next.find((app) => app.id === definition.id)
    if (existing && (existing.origin === 'built-in' || origin === 'built-in')) {
      if (existing.origin === 'built-in' && origin === 'built-in') continue
      throw new Error(`app ${definition.id} is already registered`)
    }
    next = next.filter((app) => app.id !== definition.id)
    const place = next.findIndex((app) => options.before?.includes(app.id))
    next.splice(
      place === -1 ? next.length : place,
      0,
      Object.freeze({
        ...(origin === 'installed' ? withGuardedIcons(definition) : definition),
        origin,
      })
    )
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

/**
 * What one app adds to a shared surface (a Home widget, a Settings page), with the app it came
 * from (the shell renders it under that app's host) and its key there.
 */
export type AppContribution<Item> = Item & Readonly<{ app: RegisteredApp; key: string }>

/**
 * Where a contribution is stored and linked (`#settings/<key>`): a built-in app's own id (`usage`),
 * an installed app's id and its own joined by dashes (`dev-example-notes-today`), so no installed
 * app takes or shadows a built-in widget or page, and every key is a plain kebab-case word.
 */
export function contributionKey(app: Pick<RegisteredApp, 'id' | 'origin'>, id: string): string {
  return app.origin === 'built-in' ? id : `${app.id.replaceAll('.', '-')}-${id}`
}

function collect<Item extends Readonly<{ id: string }>>(
  from: readonly RegisteredApp[],
  items: (app: RegisteredApp) => readonly Item[] | undefined
): readonly AppContribution<Item>[] {
  const seen = new Set<string>()
  const out: AppContribution<Item>[] = []
  for (const app of from)
    for (const item of items(app) ?? []) {
      const key = contributionKey(app, item.id)
      // The first claim wins: built-in apps register first, so they keep their keys.
      if (seen.has(key)) continue
      seen.add(key)
      out.push(Object.freeze({ ...item, app, key }))
    }
  return Object.freeze(out)
}

/** Every app's Home widgets, in registration order. */
export function widgetContributions(
  from: readonly RegisteredApp[] = registeredApps()
): readonly AppContribution<AppWidget>[] {
  return collect(from, (app) => app.widgets)
}

/** What the apps in `from` do without their views, in registration order. */
export function commandContributions(
  from: readonly RegisteredApp[] = registeredApps()
): readonly AppContribution<AppCommand>[] {
  return collect(from, (app) => app.commands)
}

/**
 * A Settings page: one an app gave (`body`), or the page the shell draws from an app's `settings`
 * fields (`fields`, keyed by the app's id).
 */
export type SettingsPageContribution = AppContribution<
  Omit<AppSettingsPage, 'body'> &
    (
      | Readonly<{ body: AppSettingsPage['body']; fields?: undefined }>
      | Readonly<{ body?: undefined; fields: NonNullable<AppDefinition['settings']> }>
    )
>

/** The Settings group an app's own `settings` page is listed under. */
export const APP_SETTINGS_GROUP = 'Apps'

/** Every app's Settings pages: the ones it gives, then the page for its `settings` fields. */
export function settingsPageContributions(
  from: readonly RegisteredApp[] = registeredApps()
): readonly SettingsPageContribution[] {
  return collect(from, (app) => [
    ...(app.settingsPages ?? []),
    ...(app.settings?.length
      ? [
          {
            id: app.origin === 'built-in' ? app.id : 'settings',
            label: app.name,
            group: APP_SETTINGS_GROUP,
            icon: app.icon,
            description: app.description,
            fields: app.settings,
          },
        ]
      : []),
  ]) as readonly SettingsPageContribution[]
}

/**
 * Where an app's own settings are: the page for its `settings` fields, else the first page it
 * gives. Undefined for an app with neither.
 */
export function appSettingsPageKey(
  id: string,
  from: readonly RegisteredApp[] = registeredApps()
): string | undefined {
  const pages = settingsPageContributions(from).filter((page) => page.app.id === id)
  return (pages.find((page) => page.fields) ?? pages[0])?.key
}

/**
 * The app that redraws `slot` and its tree, or undefined for ADEA's own drawing. When more than one
 * app fills a slot, the one registered last (the most recently installed or updated) draws it.
 */
export function slotContribution(
  slot: ComponentSlot,
  from: readonly RegisteredApp[] = registeredApps()
): Readonly<{ app: RegisteredApp; tree: ComponentNode }> | undefined {
  for (const app of from.toReversed()) {
    const tree = app.slots?.[slot]
    if (tree) return Object.freeze({ app, tree })
  }
  return undefined
}

/** A top-bar button an app added, ready to draw: its app, label and what pressing it runs. */
export type TopbarContribution = Readonly<{
  key: string
  app: RegisteredApp
  label: string
  run: () => void | Promise<void>
}>

/**
 * The buttons apps add at the end of the top bar while `activeAppId`'s view is open: every app's
 * global buttons, and the open app's own `scope: 'app'` ones, in registration order.
 */
export function topbarContributions(
  activeAppId: string | undefined,
  from: readonly RegisteredApp[] = registeredApps()
): readonly TopbarContribution[] {
  return Object.freeze(
    from.flatMap((app) =>
      (app.slots?.['topbar.end'] ?? []).flatMap((item) => {
        if (item.scope === 'app' && app.id !== activeAppId) return []
        const command = app.commands?.find((candidate) => candidate.id === item.command)
        if (!command) return []
        return [
          Object.freeze({
            key: contributionKey(app, item.command),
            app,
            label: item.label,
            run: () => command.run(),
          }),
        ]
      })
    )
  )
}

/**
 * Every app's file icon mappings in one, the app registered last winning a name two apps map.
 * Empty maps when no app gives any.
 */
export function fileIconContributions(
  from: readonly RegisteredApp[] = registeredApps()
): Required<{ [K in keyof FileIconMaps]-?: Readonly<Record<string, string>> }> {
  const merged = { fileNames: {}, fileExtensions: {}, folderNames: {} } as Record<
    keyof FileIconMaps,
    Record<string, string>
  >
  for (const app of from) {
    const maps = app.slots?.['files.icon']
    if (!maps) continue
    for (const kind of ['fileNames', 'fileExtensions', 'folderNames'] as const)
      Object.assign(merged[kind], maps[kind] ?? {})
  }
  return Object.freeze({
    fileNames: Object.freeze(merged.fileNames),
    fileExtensions: Object.freeze(merged.fileExtensions),
    folderNames: Object.freeze(merged.folderNames),
  })
}

/** Tests only: start from an empty registry. */
export function resetAppRegistryForTests(): void {
  publish([])
}
