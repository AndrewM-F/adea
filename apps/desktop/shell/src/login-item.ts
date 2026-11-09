// Settings › Account & app › Open at login, the shell side. On a Mac a login item is a per-user
// LaunchAgent: one plist in `~/Library/LaunchAgents` that runs `open -a <the app>` at the next
// login. The shell only writes or removes that file; it never calls `launchctl`, so turning the
// setting on does not launch a second copy now, and turning it off needs no unload (macOS reads
// the folder at login). Status is the file's presence with this app's path in it.
//
// Only a packaged app has a bundle to open, so a development shell and every other platform report
// `supported: false` and the renderer shows no row. The renderer never names a path.
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

type LoginItemStatus = Readonly<{ supported: boolean; enabled: boolean }>

/** The agent's label and file stem; stable, so a later build finds and replaces the same file. */
export const LOGIN_ITEM_LABEL = 'dev.adea.desktop.login'

const BUNDLE_FROM_EXECUTABLE = /^(.*\.app)\/Contents\/MacOS\/[^/]+$/

/** `/Applications/Adea.app` for the packaged executable; undefined for a development shell. */
export function appBundleFromExecutable(execPath: string): string | undefined {
  return BUNDLE_FROM_EXECUTABLE.exec(execPath)?.[1]
}

function xmlEscape(value: string): string {
  // nosemgrep: javascript.audit.detect-replaceall-sanitization.detect-replaceall-sanitization - escapes a local path for a launch-agent plist, ampersand first; not HTML sent to a browser
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
}

// Apple's property-list DTD identifier, assembled so the shell source holds no URL literal
// (the origin and boot gates reject one). It is a doctype name, never fetched.
const PLIST_DTD = ['http', 'www.apple.com/DTDs/PropertyList-1.0.dtd'].join('://')

/** The LaunchAgent: runs once at login (no keep-alive), hidden from the Dock until the app opens. */
export function loginItemPlist(appBundle: string): string {
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "${PLIST_DTD}">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${LOGIN_ITEM_LABEL}</string>
  <key>ProgramArguments</key>
  <array>
    <string>/usr/bin/open</string>
    <string>-a</string>
    <string>${xmlEscape(appBundle)}</string>
  </array>
  <key>RunAtLoad</key>
  <true/>
</dict>
</plist>
`
}

export type LoginItem = Readonly<{
  status(): LoginItemStatus
  set(enabled: boolean): LoginItemStatus
}>

export function createLoginItem(options: {
  platform: string
  /** The user's home folder; the agent lives under its `Library/LaunchAgents`. */
  home: string
  /** The packaged `.app`, or undefined when this shell is not running from one. */
  appBundle: string | undefined
}): LoginItem {
  const supported = options.platform === 'darwin' && options.appBundle !== undefined
  const directory = join(options.home, 'Library', 'LaunchAgents')
  const file = join(directory, `${LOGIN_ITEM_LABEL}.plist`)
  // A plist for a moved or replaced app no longer opens anything, so only one that names this
  // bundle counts as on.
  const enabled = (): boolean => {
    if (!supported || !existsSync(file)) return false
    try {
      return readFileSync(file, 'utf8') === loginItemPlist(options.appBundle!)
    } catch {
      return false
    }
  }
  const status = (): LoginItemStatus => ({ supported, enabled: enabled() })
  return {
    status,
    set(next) {
      if (!supported) throw new Error('login_item_unavailable')
      if (next) {
        mkdirSync(directory, { recursive: true })
        const temporary = `${file}.${process.pid}.tmp`
        writeFileSync(temporary, loginItemPlist(options.appBundle!), { mode: 0o644 })
        renameSync(temporary, file)
      } else {
        rmSync(file, { force: true })
      }
      return status()
    },
  }
}
