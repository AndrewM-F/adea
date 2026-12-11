// The macOS application menu. macOS delivers the standard key
// equivalents (Cmd+C, V, X, A, Z, Q, H, M, Ctrl+Cmd+F) through the application's
// main menu; a process that never installs one has none of them, so the
// window's text fields cannot copy or paste and the OS-level chords do nothing.
// The product menu is standard roles only, so no menu action is ever delivered to the shell and
// every other chord (Cmd+, among them) reaches the page. A Settings… item with a Cmd+, key
// equivalent froze the Mac app (see MenuVariant), so it exists only as a diagnostic variant.
//
// The `ApplicationMenu` seam is injected so the desktop suite can check the
// menu and the fail-open behaviour without an Electrobun runtime.
import {
  createApplicationMenu,
  createApplicationMenuHandler,
  type ApplicationMenuItem as NativeMenuItem,
} from '@adea-ai/app-framework/application-menu'

export type { NativeMenuItem }

export type NativeApplicationMenu = Readonly<{
  setApplicationMenu(menu: NativeMenuItem[]): void
  on?(name: 'application-menu-clicked', handler: (event: unknown) => void): void
}>

/** The one menu item the page handles: it opens Settings. */
export const OPEN_SETTINGS_MENU_ACTION = 'open-settings'
/** The shell event the page listens for to open Settings from the native menu. */
export const DESKTOP_MENU_OPEN_SETTINGS_EVENT = 'desktop-menu-open-settings'

/**
 * How much of the Settings… item the menu carries. The product is `roles-only`: standard roles
 * only, so no menu action is ever delivered and Cmd+, reaches the page like any other chord.
 * The Settings… item (`full`, or `no-accelerator` without its key equivalent) froze the Mac app
 * when its key equivalent was used, so it stays reachable only for diagnosis through
 * `ADEA_MENU_VARIANT`; `none` installs no menu.
 */
export type MenuVariant = 'full' | 'no-accelerator' | 'roles-only' | 'none'

/** Reads a variant name; anything unknown is the product menu. */
export function menuVariantFrom(value: string | undefined): MenuVariant {
  return value === 'full' || value === 'no-accelerator' || value === 'none' ? value : 'roles-only'
}

/**
 * The macOS key equivalents of the standard roles that Electrobun leaves without one. Electrobun
 * (2.0.5) gives a role item a key equivalent only for the Edit roles (undo through select all), so
 * the menu's Quit, Hide and Minimize had none and Cmd+Q did nothing. A bare key means Command.
 * Close keeps none: Cmd+W is the page's (it closes the focused pane).
 */
const ROLE_KEY_EQUIVALENTS: Readonly<Record<string, string>> = {
  quit: 'q',
  hide: 'h',
  hideOthers: 'Command+Alt+h',
  minimize: 'm',
  toggleFullScreen: 'Control+Command+f',
}

/** Gives each standard role item its macOS key equivalent, unless it already names one. */
export function withRoleKeyEquivalents(items: readonly NativeMenuItem[]): NativeMenuItem[] {
  return items.map((item) => {
    if ('type' in item) return item
    const accelerator = item.role && !item.accelerator ? ROLE_KEY_EQUIVALENTS[item.role] : undefined
    return {
      ...item,
      ...(accelerator ? { accelerator } : {}),
      ...(item.submenu ? { submenu: withRoleKeyEquivalents(item.submenu) } : {}),
    }
  })
}

/** The standard application, Edit, View and Window menus; `undefined` where the OS has none to fill. */
export function standardApplicationMenu(
  name: string,
  platform: string,
  variant: MenuVariant = 'roles-only'
): readonly NativeMenuItem[] | undefined {
  if (platform !== 'darwin' || variant === 'none') return undefined
  const menu = createApplicationMenu({
    name,
    platform,
    settings: variant !== 'roles-only',
    macOS: {
      about: 'native',
      help: false,
      settingsAccelerator: variant === 'full',
      settingsAction: OPEN_SETTINGS_MENU_ACTION,
    },
  })
  return menu ? withRoleKeyEquivalents(menu) : menu
}

/**
 * Installs the menu. A host that cannot set one leaves the app running without
 * it, as before; the reason is logged, never thrown.
 */
export function installStandardApplicationMenu(options: {
  applicationMenu: NativeApplicationMenu | undefined
  name: string
  platform: string
  log(line: string): void
  /** Called with the action of a chosen non-role item, such as {@link OPEN_SETTINGS_MENU_ACTION}. */
  onAction?(action: string): void
  variant?: MenuVariant
}): boolean {
  const variant = options.variant ?? 'roles-only'
  if (variant !== 'roles-only') options.log(`application menu variant: ${variant}`)
  try {
    const menu = standardApplicationMenu(options.name, options.platform, variant)
    if (!menu) return false
    if (!options.applicationMenu) throw new Error('this Electrobun build has no application menu')
    options.applicationMenu.setApplicationMenu([...menu])
    options.applicationMenu.on?.(
      'application-menu-clicked',
      // The menu carries no shared commands or help links; only app actions reach the shell.
      createApplicationMenuHandler({
        command: () => undefined,
        openExternal: () => false,
        action: (action) => {
          options.log(`application menu action: ${action}`)
          options.onAction?.(action)
        },
      })
    )
    return true
  } catch (error) {
    options.log(`application menu unavailable: ${String(error)}`)
    return false
  }
}

/**
 * Turns a chosen non-role menu item into what the shell does about it. The menu's click callback
 * runs inside the native event loop, so it returns at once and tells the page on the next turn.
 * It never touches the window: the app is already frontmost when a menu item is chosen, and
 * Electrobun's window activation is a synchronous main-thread call that, made while the menu
 * is still handling its key equivalent, can leave the menu-bar tracking session unfinished (the
 * app then ignores every event while its threads sit idle, as the Mac samples showed).
 */
export function menuActionHandler(options: {
  /** Tells the page; the shell event bus. */
  publish(event: string, payload: null): void
  log(line: string): void
  /** Runs `task` after the native callback has returned. */
  defer?(task: () => void): void
}): (action: string) => void {
  const defer = options.defer ?? ((task: () => void) => void setTimeout(task, 0))
  return (action) => {
    if (action !== OPEN_SETTINGS_MENU_ACTION) return
    defer(() => {
      try {
        options.publish(DESKTOP_MENU_OPEN_SETTINGS_EVENT, null)
      } catch (error) {
        options.log(`could not open Settings: ${String(error)}`)
      }
    })
  }
}
