// Ambient shape of the Electrobun main-process API the shell uses. Electrobun
// 2.0.5 ships its runtime through Hutch (its npm package carries no type
// definitions), so the shell declares the narrow surface it calls: one window
// bound to the loopback URL. Keep this minimal — a wider declaration would
// typecheck code the shell does not use.
declare module 'electrobun/bun' {
  export type BrowserWindowOptions = {
    title?: string
    /** Verified against the pinned 2.0.5 BrowserWindow API. */
    titleBarStyle?: 'default' | 'hiddenInset'
    /** Nudges the native traffic lights from their hiddenInset position. */
    trafficLightOffset?: { x: number; y: number }
    /**
     * Verified against the pinned 2.0.5 BrowserWindow API: the window
     * background is see-through, set at creation only (no runtime setter).
     * The page keeps painting its own background, so the alpha-mixed
     * appearance surface composites over the desktop.
     */
    transparent?: boolean
    /** The window's view renderer; the shell selects `native` only for acceptance runs. */
    renderer?: 'native' | 'cef'
    url?: string
    frame?: { width?: number; height?: number; x?: number; y?: number }
  }
  /**
   * The view a window creates. The constructor stores `options.partition` and
   * then calls `init()`, which passes `this.partition` to native creation;
   * `constructPartitionedWindow` relies on that order.
   */
  export class BrowserView {
    id: number
    renderer: 'native' | 'cef'
    partition: string | null
    init(this: { partition: string | null }): unknown
  }
  export class BrowserWindow {
    constructor(options: BrowserWindowOptions)
    webview: BrowserView
    close(): void
    /** Surfaces the window (verified against the pinned 2.0.5 BrowserWindow API). */
    activate(): void
    on(event: 'focus' | 'blur', listener: () => void): void
  }
  /**
   * The main-process app handle. Only the deep-link subscription the shell
   * uses is declared: Electrobun's `app.on('open-url', ...)` passes the event
   * data (`{ url }`) and returns a disposer; the URL-scheme registration itself
   * is declarative (`electrobun.config.ts` `app.urlSchemes`).
   */
  export const app: {
    on(name: 'open-url', handler: (payload: { url?: unknown }) => void): () => void
  }
  /**
   * The native application menu (macOS and Windows). Declared as the framework's
   * Electrobun 2.0.5 template uses it; the shell installs roles only.
   */
  export const ApplicationMenu: {
    setApplicationMenu(menu: unknown[]): void
    /** A non-role item was chosen; `event.data.action` is the item's `action`. */
    on(name: 'application-menu-clicked', handler: (event: unknown) => void): void
  }
  export const Utils: {
    showNotification(request: { title: string; body: string; silent?: boolean }): void
    /**
     * Native modal message box; resolves the index of the button the user chose, or `cancelId`
     * when the box is dismissed.
     */
    showMessageBox(options: {
      type?: 'info' | 'warning' | 'error' | 'question'
      title?: string
      message?: string
      detail?: string
      buttons?: string[]
      defaultId?: number
      cancelId?: number
    }): Promise<{ response: number }>
    /** Quits the app; the update handoff calls it once the helper is armed. */
    quit(): void
    /**
     * Native open panel; resolves the picked absolute paths, `[]` when the
     * user cancels. Verified against the pinned 2.0.5 `Utils.openFileDialog`;
     * the shell only asks for a single directory.
     */
    openFileDialog(options?: {
      startingFolder?: string
      allowedFileTypes?: string
      canChooseFiles?: boolean
      canChooseDirectory?: boolean
      allowsMultipleSelection?: boolean
    }): Promise<string[]>
  }
}
