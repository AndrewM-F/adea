/**
 * What an Adea app is. Every destination in the rail, built in or installed from the App Library,
 * is one `defineApp(...)` result: its identity, the frame regions it uses, how its views load, its
 * settings and its commands. The shell draws the frame (rail, top bar, sidebars, settings page,
 * command palette) from this description, so an app only writes its own content.
 */
import type { JSX } from '@solidjs/web'
import type { Component } from 'solid-js'

import type { AppSettingField } from './settings'
import type { AppServices } from './host'

/** The frame regions an app opts into. The top bar reads this; a view never draws its own frame. */
export type AppLayout = Readonly<{
  /** A contextual sidebar on the left, behind the top bar's leading toggle. */
  sidebar: boolean
  /** A right utility sidebar, behind the top bar's trailing toggle. */
  utilities: boolean
}>

export const fullWidth: AppLayout = Object.freeze({ sidebar: false, utilities: false })

/**
 * The workspace mode an app sits in. Core views own a mode; other apps borrow the services of
 * one (`dev` gives the dev runtime: projects, terminals, files; `agent` gives conversations).
 */
export type AppSurface = 'agent' | 'dev' | 'virtual'

/** How an app's region loads. Always lazy, so an app costs nothing until it is opened. */
export type AppViewLoader = () => Promise<Component>

export type AppCommand = Readonly<{
  id: string
  title: string
  /** A default chord in the shortcut registry's notation (`mod+shift+u`); users can rebind it. */
  shortcut?: string
  run: () => void | Promise<void>
}>

/** Where an app comes from. Only the shell sets `source`; a definition never claims it. */
export type AppOrigin = 'built-in' | 'installed'

export type AppDefinition = Readonly<{
  /** Stable id: a short word for built-in apps (`usage`), reverse-DNS for installed ones. */
  id: string
  name: string
  /** One line for the App Library card. */
  description: string
  /** The rail button's label and tooltip, when it differs from `name` (`Agent view`). */
  railLabel?: string
  /** The rail and App Library icon. */
  icon: Component<{ class?: string; size?: number }>
  layout: AppLayout
  surface: AppSurface
  /**
   * In the rail on a fresh profile. Everything else is in the App Library until the user turns it
   * on, and an installed app is never on by default.
   */
  defaultEnabled?: boolean
  /**
   * Drawn by the shell itself rather than through `main` (Agent, Dev, Virtual, Kanban while they
   * move onto the SDK). The shell still reads their identity, layout and settings from here.
   */
  shellDrawn?: boolean
  /** The app's main content. */
  main?: AppViewLoader
  /** The left sidebar's content, when `layout.sidebar`. */
  sidebar?: AppViewLoader
  /** The right utilities' content, when `layout.utilities`. */
  utilities?: AppViewLoader
  /** Settings the shell renders as the app's page in Settings and stores per workspace. */
  settings?: readonly AppSettingField[]
  /** Commands for the palette and the shortcut registry. */
  commands?: readonly AppCommand[]
  /**
   * Runs when the user turns the app off (rail or App Library), with the shell's services: the
   * place to clear what the app saved while it was on.
   */
  onDisabled?: (services: Partial<AppServices>) => void | Promise<void>
  /** Search words for the App Library besides the name and description. */
  keywords?: readonly string[]
}>

const BUILT_IN_ID = /^[a-z][a-z0-9-]{1,30}$/
const INSTALLED_ID = /^[a-z][a-z0-9-]*(\.[a-z][a-z0-9-]*){1,4}$/

export class AppDefinitionError extends Error {}

/**
 * Checks and freezes an app definition. Throws on a definition the shell could not draw, so a
 * mistake shows up when the app loads rather than as a broken frame.
 */
export function defineApp(definition: AppDefinition): AppDefinition {
  const fail = (message: string): never => {
    throw new AppDefinitionError(`defineApp(${definition.id}): ${message}`)
  }
  if (!BUILT_IN_ID.test(definition.id) && !INSTALLED_ID.test(definition.id)) fail('invalid id')
  if (!definition.name.trim() || definition.name.length > 40) fail('name must be 1-40 characters')
  if (!definition.description.trim() || definition.description.length > 200)
    fail('description must be 1-200 characters')
  if (!definition.shellDrawn && !definition.main) fail('needs main (or shellDrawn)')
  if (definition.sidebar && !definition.layout.sidebar)
    fail('sidebar given but layout.sidebar is off')
  if (definition.utilities && !definition.layout.utilities)
    fail('utilities given but layout.utilities is off')
  const keys = new Set<string>()
  for (const field of definition.settings ?? []) {
    if (keys.has(field.key)) fail(`duplicate setting ${field.key}`)
    keys.add(field.key)
  }
  const commands = new Set<string>()
  for (const command of definition.commands ?? []) {
    if (commands.has(command.id)) fail(`duplicate command ${command.id}`)
    commands.add(command.id)
  }
  return Object.freeze({ ...definition, layout: Object.freeze({ ...definition.layout }) })
}

/** Lazy view helper: `view(() => import('./usage'), 'UsageView')`. */
export function view<Module extends Record<string, unknown>>(
  load: () => Promise<Module>,
  name: keyof Module & string
): AppViewLoader {
  return () => load().then((module) => module[name] as Component)
}

export type AppElement = JSX.Element
