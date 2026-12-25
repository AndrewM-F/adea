/**
 * What an Adea app is. Every destination in the rail, built in or installed from the App Library,
 * is one `defineApp(...)` result: its identity, the frame regions it uses, how its views load, its
 * settings and its commands. The shell draws the frame (rail, top bar, sidebars, settings page)
 * from this description, so an app only writes its own content.
 */
import type { JSX } from '@solidjs/web'
import type { Component } from 'solid-js'

import { checkAppSlots, type AppSlots } from './component-tree'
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

/** The local project and runtime session whose primary agent pane owns this contribution. */
export type AppAgentPaneProps = Readonly<{
  projectId: string
  runtimeSessionId: string
}>

export type AppAgentPaneLoader = () => Promise<Component<AppAgentPaneProps>>

/** A panel the shell opens over the view on screen, drawn by the app that offers it. */
export type AppPanel = 'search'

/** The rail, App Library, widget, settings and utility icon. */
export type AppIcon = Component<{ class?: string; size?: number }>

/**
 * A card an app puts on Home. Home draws the card (its title, icon, count, the drag handle and the
 * loading rows) and lays the cards out; the body is the app's own. The body reads how many rows
 * the card has room for, and tells the header what to show, through `useWidgetFrame()`.
 */
export type AppWidget = Readonly<{
  /** Unique in the app. An installed app's widget is keyed `<app id, dashed>-<id>`. */
  id: string
  title: string
  icon: AppIcon
  /** On Home on a fresh profile; the person shows or hides any widget in Customize. */
  defaultShown?: boolean
  /** Which of Home's three columns it starts in on a fresh profile (the second by default). */
  defaultColumn?: 0 | 1 | 2
  body: AppViewLoader
}>

/**
 * A page an app adds to Settings. The shell lists it under `group` and draws its heading; the body
 * is the app's own, under the app's host. An app's `settings` fields get a page of their own
 * without one of these.
 */
export type AppSettingsPage = Readonly<{
  /** The `#settings/<id>` deep link. An installed app's is `#settings/<app id, dashed>-<id>`. */
  id: string
  label: string
  /** The Settings group it is listed under (`Account`, `Automations`, ...). */
  group: string
  icon: AppIcon
  /** One line under the page's heading. */
  description?: string
  body: AppViewLoader
}>

/** Something the app does without its view: Search lists it, and a `slots['topbar.end']` button can run it. */
export type AppCommand = Readonly<{
  id: string
  title: string
  /**
   * Keys that run it while the app is open, such as `mod+shift+y` (`mod` is ⌘ on a Mac and Ctrl
   * elsewhere). They need Ctrl, Alt, ⌘ or a function key; ADEA's own shortcuts and the keys that
   * edit text go first.
   */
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
  icon: AppIcon
  /** Optional monochrome icon used on the siderail instead of `icon`. */
  railIcon?: AppIcon
  layout: AppLayout
  surface: AppSurface
  /**
   * In the rail on a fresh profile. Everything else is in the App Library until the user turns it
   * on, and an installed app is never on by default.
   */
  defaultEnabled?: boolean
  /**
   * Part of the frame itself (Home, Settings, the App Library): always on, never in the rail's app
   * list or the App Library. Only a built-in app can be one.
   */
  system?: boolean
  /**
   * The app's main content. Every app has one, unless it is a mode of another app (`modeOf`) or
   * only contributes Home widgets or Settings pages.
   */
  main?: AppViewLoader
  /** Supplemental content shown in the primary local agent pane. */
  agentPane?: AppAgentPaneLoader
  /**
   * Keep `main` mounted, hidden, once it has shown: switching back reuses it (scroll, focus,
   * drafts, terminals) instead of building it again. `useAppActive()` is false while it is hidden;
   * a kept view should do no work then (timers, polling, window shortcuts).
   */
  keepMounted?: boolean
  /**
   * Opens another app's `main` in a mode instead of drawing a region of its own: Kanban is the
   * Agent app in its `board` mode. The other app reads the mode with `useAppMode()`; a kept-mounted
   * one changes mode only while it shows, so leaving this app never rebuilds it in the background.
   */
  modeOf?: Readonly<{ app: string; mode: string }>
  /**
   * Shell panels the app's kept-mounted `main` opens over whichever view shows (Agent's `search`
   * palette). Asking for one mounts the region, hidden, if it has not shown yet.
   */
  panels?: readonly AppPanel[]
  /** The left sidebar's content, when `layout.sidebar`. */
  sidebar?: AppViewLoader
  /** The right utilities' content, when `layout.utilities`. */
  utilities?: AppViewLoader
  /** Settings the shell renders as the app's page in Settings and stores per workspace. */
  settings?: readonly AppSettingField[]
  /** Cards the app adds to Home. */
  widgets?: readonly AppWidget[]
  /** Pages the app adds to Settings, besides the one its `settings` fields get. */
  settingsPages?: readonly AppSettingsPage[]
  /** Commands for the palette and the shortcut registry. */
  commands?: readonly AppCommand[]
  /**
   * Parts of ADEA's own views the app fills (component-tree.ts): `kanban.card` replaces every task
   * card on the Kanban board with a component tree; `topbar.end` adds buttons that run its
   * commands at the end of the top bar; `files.icon` maps file and folder names to icons.
   */
  slots?: AppSlots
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
const CONTRIBUTION_ID = /^[a-z][a-z0-9]*(-[a-z0-9]+){0,8}$/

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
  let slots: AppSlots | undefined
  try {
    slots =
      definition.slots === undefined
        ? undefined
        : checkAppSlots(
            definition.slots,
            (definition.commands ?? []).map((command) => command.id)
          )
  } catch (error) {
    fail(error instanceof Error ? error.message : 'invalid slots')
  }
  const contributes = Boolean(
    definition.widgets?.length ||
    definition.settingsPages?.length ||
    Object.keys(slots ?? {}).length
  )
  if (definition.modeOf) {
    if (definition.main || definition.sidebar || definition.utilities)
      fail('a mode of another app draws no region of its own')
    if (definition.modeOf.app === definition.id) fail('an app cannot be a mode of itself')
    if (!definition.modeOf.mode.trim()) fail('modeOf needs a mode')
  } else if (!definition.main && !contributes)
    fail('needs main (or modeOf, or widgets, settings pages or slots)')
  if (definition.keepMounted && !definition.main) fail('keepMounted needs main')
  if (definition.panels?.length && !definition.keepMounted) fail('panels need keepMounted')
  if (definition.system && !BUILT_IN_ID.test(definition.id)) fail('only a built-in app is system')
  if (definition.sidebar && !definition.layout.sidebar)
    fail('sidebar given but layout.sidebar is off')
  if (definition.utilities && !definition.layout.utilities)
    fail('utilities given but layout.utilities is off')
  const unique = (kind: string, ids: readonly string[]) => {
    const seen = new Set<string>()
    for (const id of ids) {
      if (!CONTRIBUTION_ID.test(id)) fail(`invalid ${kind} id ${id}`)
      if (seen.has(id)) fail(`duplicate ${kind} ${id}`)
      seen.add(id)
    }
  }
  unique('widget', definition.widgets?.map((widget) => widget.id) ?? [])
  unique('settings page', definition.settingsPages?.map((page) => page.id) ?? [])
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
  return Object.freeze({
    ...definition,
    layout: Object.freeze({ ...definition.layout }),
    ...(definition.modeOf ? { modeOf: Object.freeze({ ...definition.modeOf }) } : {}),
    ...(definition.panels ? { panels: Object.freeze([...definition.panels]) } : {}),
    ...(definition.widgets ? { widgets: frozen(definition.widgets) } : {}),
    ...(definition.settingsPages ? { settingsPages: frozen(definition.settingsPages) } : {}),
    ...(slots ? { slots } : {}),
  })
}

function frozen<Item extends object>(
  items: readonly Item[] | undefined
): readonly Item[] | undefined {
  return items ? Object.freeze(items.map((item) => Object.freeze({ ...item }))) : undefined
}

/** Lazy view helper: `view(() => import('./usage'), 'UsageView')`. */
export function view<Module extends Record<string, unknown>>(
  load: () => Promise<Module>,
  name: keyof Module & string
): AppViewLoader {
  return () => load().then((module) => module[name] as Component)
}

export type AppElement = JSX.Element

export type {
  AppSlots,
  ComponentNode,
  ComponentSlot,
  ComponentValue,
  KanbanCardAction,
  KanbanCardField,
} from './component-tree'
