import type { Page } from '@playwright/test'

/**
 * Adea's default keys differ by platform (Settings › Keyboard shortcuts): a Mac uses ⌘, while
 * Windows and Linux follow their terminals and desktops. The app picks the platform the browser
 * reports (`detectShortcutPlatform` in packages/dev-view/src/shortcuts.ts), not the machine running
 * the suite: an emulated device such as Desktop Chrome reports Windows on any host. So a spec
 * presses the keys for the platform its page reports.
 */
export type BrowserPlatform = 'mac' | 'windows' | 'linux'

const platforms = new WeakMap<Page, Promise<BrowserPlatform>>()

/** The platform the page's browser reports, read the way the app's shortcut registry reads it. */
export function browserPlatform(page: Page): Promise<BrowserPlatform> {
  let platform = platforms.get(page)
  if (!platform) {
    platform = page.evaluate((): BrowserPlatform => {
      const nav = navigator as Navigator & { userAgentData?: { platform?: string } }
      const reported = nav.userAgentData?.platform || nav.platform || ''
      if (/mac|iphone|ipad|ipod/i.test(reported)) return 'mac'
      if (/win/i.test(reported)) return 'windows'
      return 'linux'
    })
    platforms.set(page, platform)
  }
  return platform
}

/** The keys for one shortcut on the page's platform: the Mac's, or the ones Windows and Linux share. */
const chord = async (page: Page, mac: string, other: string): Promise<string> =>
  (await browserPlatform(page)) === 'mac' ? mac : other

export const focusMode = (page: Page) => chord(page, 'Meta+Shift+f', 'Control+Shift+z')

export const markUnread = async (page: Page): Promise<string> =>
  ({ mac: 'Meta+Shift+u', windows: 'Control+Shift+u', linux: 'Alt+Shift+u' })[
    await browserPlatform(page)
  ]

export const paneMove = (page: Page, direction: 'Left' | 'Right' | 'Up' | 'Down') =>
  chord(page, `Meta+Alt+Arrow${direction}`, `Alt+Shift+Arrow${direction}`)

/** Reopen the last pane closed in this window (the top bar has no button for it). */
export const reopenPane = (page: Page) => chord(page, 'Meta+Shift+t', 'Control+Shift+r')
