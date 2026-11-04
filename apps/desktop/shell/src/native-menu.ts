// The macOS application menu. Chromium on macOS delivers the standard key
// equivalents (Cmd+C, V, X, A, Z, Q, H, M, Ctrl+Cmd+F) through the application's
// main menu; a process that never installs one has none of them, so the
// window's text fields cannot copy or paste and the OS-level chords do nothing.
// The product menu is standard roles only, so no menu action is ever delivered to the shell and
// every other chord (Cmd+, among them) reaches the page. A Settings… item with a Cmd+, key
// equivalent froze the Mac app (see MenuVariant), so it exists only as a diagnostic variant.
//
// The `ApplicationMenu` seam is injected so the desktop suite can check the
// menu and the fail-open behaviour without an Electrobun runtime.
export type NativeMenuItem =
  | Readonly<{ type: 'separator' }>
  | Readonly<{ label: string; submenu: readonly NativeMenuItem[] }>
  | Readonly<{ role: string; label?: string }>
  | Readonly<{ label: string; action: string; accelerator?: string }>

export type NativeApplicationMenu = Readonly<{
  setApplicationMenu(menu: NativeMenuItem[]): void
  on?(name: 'application-menu-clicked', handler: (event: unknown) => void): void
}>

/** The one menu item the page handles: it opens Settings. */
export const OPEN_SETTINGS_MENU_ACTION = 'open-settings'
/** The shell event the page listens for to open Settings from the native menu. */
export const DESKTOP_MENU_OPEN_SETTINGS_EVENT = 'desktop-menu-open-settings'

/** The Settings… key equivalent: Electrobun's bare-key form, Cmd implied on macOS. */
export const SETTINGS_ACCELERATOR = ','

const separator = { type: 'separator' } as const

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

/** The standard application, Edit, View and Window menus; `undefined` where the OS has none to fill. */
export function standardApplicationMenu(
  name: string,
  platform: string,
  variant: MenuVariant = 'roles-only'
): readonly NativeMenuItem[] | undefined {
  if (platform !== 'darwin' || variant === 'none') return undefined
  const settings: readonly NativeMenuItem[] =
    variant === 'roles-only'
      ? []
      : [
          {
            label: 'Settings…',
            action: OPEN_SETTINGS_MENU_ACTION,
            ...(variant === 'full' ? { accelerator: SETTINGS_ACCELERATOR } : {}),
          },
          separator,
        ]
  return [
    {
      label: name,
      submenu: [
        { role: 'about', label: `About ${name}` },
        separator,
        ...settings,
        { role: 'hide' },
        { role: 'hideOthers' },
        { role: 'showAll' },
        separator,
        { role: 'quit' },
      ],
    },
    {
      label: 'Edit',
      submenu: [
        { role: 'undo' },
        { role: 'redo' },
        separator,
        { role: 'cut' },
        { role: 'copy' },
        { role: 'paste' },
        { role: 'pasteAndMatchStyle' },
        { role: 'delete' },
        { role: 'selectAll' },
      ],
    },
    { label: 'View', submenu: [{ role: 'toggleFullScreen' }] },
    {
      label: 'Window',
      submenu: [{ role: 'minimize' }, { role: 'zoom' }, separator, { role: 'bringAllToFront' }],
    },
  ]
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
  const menu = standardApplicationMenu(options.name, options.platform, variant)
  if (!menu) return false
  try {
    if (!options.applicationMenu) throw new Error('this Electrobun build has no application menu')
    options.applicationMenu.setApplicationMenu([...menu])
    options.applicationMenu.on?.('application-menu-clicked', (event) => {
      const action = (event as { data?: { action?: unknown } } | null)?.data?.action
      if (typeof action === 'string' && action) {
        options.log(`application menu action: ${action}`)
        options.onAction?.(action)
      }
    })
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
