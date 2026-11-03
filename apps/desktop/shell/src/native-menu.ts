// The macOS application menu. Chromium on macOS delivers the standard key
// equivalents (Cmd+C, V, X, A, Z, Q, H, M, Ctrl+Cmd+F) through the application's
// main menu; a process that never installs one has none of them, so the
// window's text fields cannot copy or paste and the OS-level chords do nothing.
// This menu is only the standard roles, so every item is handled natively and
// none needs a command routed to the page: Settings keeps its in-page Cmd+, chord.
//
// The `ApplicationMenu` seam is injected so the desktop suite can check the
// menu and the fail-open behaviour without an Electrobun runtime.
export type NativeMenuItem =
  | Readonly<{ type: 'separator' }>
  | Readonly<{ label: string; submenu: readonly NativeMenuItem[] }>
  | Readonly<{ role: string }>

export type NativeApplicationMenu = Readonly<{
  setApplicationMenu(menu: NativeMenuItem[]): void
}>

const separator = { type: 'separator' } as const

/** The standard application, Edit, View and Window menus; `undefined` where the OS has none to fill. */
export function standardApplicationMenu(
  name: string,
  platform: string
): readonly NativeMenuItem[] | undefined {
  if (platform !== 'darwin') return undefined
  return [
    {
      label: name,
      submenu: [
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
}): boolean {
  const menu = standardApplicationMenu(options.name, options.platform)
  if (!menu) return false
  try {
    if (!options.applicationMenu) throw new Error('this Electrobun build has no application menu')
    options.applicationMenu.setApplicationMenu([...menu])
    return true
  } catch (error) {
    options.log(`application menu unavailable: ${String(error)}`)
    return false
  }
}
