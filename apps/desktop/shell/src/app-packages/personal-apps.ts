// Personal apps: folders under `~/.adea/apps/<name>` the owner or their agent writes. Each one with
// an `adea-app.json` installs as the owner's own app (the `local` source: it runs in Adea's window
// with everything granted) and installs again whenever its files change, so an agent's edit shows
// up without a click. Deleting the folder removes the app.
//
// The folder also carries AGENTS.md, the guide an agent reads before writing an app there: the App
// SDK in brief, the slots an app can fill and the manifest fields. Adea rewrites it when its own
// copy changes and leaves an AGENTS.md it didn't write alone.
import { createHash } from 'node:crypto'
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  watch,
} from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

import { writeFileDurably } from '../durable-file'
import { APP_MANIFEST_FILE } from './manifest'

/** `~/.adea/apps`. */
export function defaultPersonalAppsRoot(home: string = homedir()): string {
  return join(home, '.adea', 'apps')
}

const GUIDE_FILE = 'AGENTS.md'
const GUIDE_MARKER = '<!-- adea-personal-apps-guide v1 -->'
/** Folders and files a fingerprint skips: dependencies and editor or VCS state. */
const SKIPPED = new Set(['node_modules'])
const MAX_FINGERPRINT_ENTRIES = 20_000

/** The personal app folders: direct children of `root` holding an `adea-app.json`. */
export function personalAppFolders(root: string): string[] {
  if (!existsSync(root)) return []
  let names: string[]
  try {
    names = readdirSync(root).toSorted()
  } catch {
    return []
  }
  return names.flatMap((name) => {
    if (name.startsWith('.')) return []
    const dir = join(root, name)
    try {
      if (!lstatSync(dir).isDirectory()) return []
      return lstatSync(join(dir, APP_MANIFEST_FILE)).isFile() ? [dir] : []
    } catch {
      return []
    }
  })
}

/**
 * Whether the owner removed an app's folder. One that is there without its manifest (an editor or a
 * checkout replacing files) or can't be looked at isn't gone.
 */
export function folderGone(dir: string): boolean {
  try {
    lstatSync(dir)
    return false
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT'
  }
}

/**
 * A cheap fingerprint of a folder (each file's path, size and modified time), so a change is seen
 * without reading the files. The install itself hashes what it copies.
 */
export function folderFingerprint(dir: string): string {
  const hash = createHash('sha256')
  let entries = 0
  const walk = (path: string, prefix: string) => {
    let names: string[]
    try {
      names = readdirSync(path).toSorted()
    } catch {
      return
    }
    for (const name of names) {
      if (name.startsWith('.') || SKIPPED.has(name)) continue
      if (++entries > MAX_FINGERPRINT_ENTRIES) return
      const full = join(path, name)
      let stat
      try {
        stat = lstatSync(full)
      } catch {
        continue
      }
      const relative = prefix ? `${prefix}/${name}` : name
      if (stat.isDirectory()) walk(full, relative)
      else if (stat.isFile()) hash.update(`${relative}\0${stat.size}\0${stat.mtimeMs}\n`)
    }
  }
  walk(dir, '')
  return hash.digest('hex')
}

function folderIdentity(path: string): string | undefined {
  try {
    const { dev, ino, birthtimeMs } = statSync(path)
    return `${dev}:${ino}:${birthtimeMs}`
  } catch {
    return undefined
  }
}

/**
 * Calls `onChange` (debounced) when anything under `root` changes. Uses the platform's recursive
 * watch where it has one and checks every few seconds otherwise; a root that doesn't exist yet is
 * picked up once it does. Returns the stop function.
 */
export function watchPersonalApps(
  root: string,
  onChange: () => void,
  options: Readonly<{ debounceMs?: number; pollMs?: number }> = {}
): () => void {
  const debounceMs = options.debounceMs ?? 300
  const pollMs = options.pollMs ?? 2_000
  let timer: ReturnType<typeof setTimeout> | undefined
  let watcher: ReturnType<typeof watch> | undefined
  /** Which folder the watcher is on: one deleted and made again is another folder. */
  let watched: string | undefined
  let stopped = false
  const changed = () => {
    if (stopped) return
    clearTimeout(timer)
    timer = setTimeout(onChange, debounceMs)
    timer.unref?.()
  }
  const attach = () => {
    if (watcher || stopped || !existsSync(root)) return
    try {
      watched = folderIdentity(root)
      watcher = watch(root, { recursive: true }, changed)
      watcher.on('error', () => {
        watcher?.close()
        watcher = undefined
      })
      changed()
    } catch {
      watcher = undefined
    }
  }
  attach()
  // The poll attaches the watcher once the folder appears and, where recursive watching isn't
  // available or a watcher died, is how changes are seen.
  let last = ''
  const poll = setInterval(() => {
    if (watcher && folderIdentity(root) !== watched) {
      watcher.close()
      watcher = undefined
      // The old watcher may end without a word about the folder it lost.
      changed()
    }
    attach()
    if (watcher) return
    const now = personalAppFolders(root)
      .map((dir) => `${dir}:${folderFingerprint(dir)}`)
      .join('\n')
    if (now !== last) {
      last = now
      changed()
    }
  }, pollMs)
  poll.unref?.()
  return () => {
    stopped = true
    clearTimeout(timer)
    clearInterval(poll)
    watcher?.close()
  }
}

/** Writes the agent guide into `root` (creating it), unless the owner wrote their own AGENTS.md. */
export function writePersonalAppsGuide(root: string): void {
  mkdirSync(root, { recursive: true, mode: 0o700 })
  const path = join(root, GUIDE_FILE)
  if (existsSync(path)) {
    let current: string
    try {
      current = readFileSync(path, 'utf8')
    } catch {
      return
    }
    if (!current.startsWith(GUIDE_MARKER) || current === PERSONAL_APPS_GUIDE) return
  }
  writeFileDurably(path, PERSONAL_APPS_GUIDE, { mode: 0o644 })
}

/**
 * The agent skill: what an agent needs to write a personal app that loads.
 * @public The test-suite personal apps tests import this.
 */
export const PERSONAL_APPS_GUIDE = `${GUIDE_MARKER}
# Writing ADEA apps

Each folder here is one of your apps. ADEA installs a folder that has an \`adea-app.json\` and
installs it again whenever a file in it changes, so an edit shows up in a second. Delete the folder
to remove the app. Personal apps run inside ADEA with your access, like ADEA's own apps.

If an app breaks ADEA, open App Library and turn on Safe mode (or start ADEA with \`--safe-mode\`):
every app you added or downloaded stays off until you turn it back off.

## Layout

\`\`\`
my-app/
  adea-app.json        the manifest
  package.json         devDependencies: vite, @solidjs/vite-plugin, @adea-ai/app-sdk
  vite.config.ts       plugins: [solid(), adeaApp({ entry: 'src/app.tsx' })]
  src/app.tsx          the app's defineApp(...)
  dist/app/main.js     what \`vite build\` writes and ADEA loads (main.css beside it)
  icon.svg             optional
\`\`\`

When \`dist/\` exists only it (plus the manifest, icon, README and LICENSE) is installed, so run
\`vite build\` (or \`vite build --watch\` while you work) after a change. The \`adeaApp\` plugin
from \`@adea-ai/app-sdk/vite\` swaps Solid, the SDK and the common \`@adea-ai/ui\` components for
ADEA's own copies, so the app stays small.

## adea-app.json

\`\`\`json
{
  "schema": "adea.app/v1",
  "id": "me.example.my-app",
  "name": "My app",
  "version": "0.1.0",
  "description": "One line for the App Library.",
  "publisher": "Me",
  "kind": "module",
  "sdk": 1,
  "minAdea": "0.159.0",
  "module": { "entry": "app/main.js" },
  "permissions": []
}
\`\`\`

- \`id\`: reverse-DNS, lowercase (\`me.example.my-app\`).
- \`version\`: semver. Personal apps reload without a version bump.
- \`module.entry\`: the path inside \`dist/\` (\`app/main.js\`, as \`vite build\` writes it).
- \`permissions\` (at most 16): \`project-files\`, \`notifications\`, \`clipboard-write\`,
  \`clipboard-read\`, \`harness-launch\`, \`network:<host>\`, and for a sidecar \`mcp-server\`,
  \`network:*\`, \`network:direct\`, \`loopback:<port>\`, \`config:<name>\`, \`socket:<name>\`. Personal apps get all they
  list. Storage, settings and secrets need no permission.
- \`settings\` (optional): fields ADEA draws on the app's Settings page (\`switch\`, \`choice\`,
  \`text\`, \`number\`, \`secret\`).
- \`sidecar\` (optional): \`{ "command": ["sidecar.js"], "runtime": "bun", "scope": "app" }\`
  (or \`"project"\`), a Bun process started on first use. Like \`module.entry\`, its path is
  the one inside \`dist/\`. Its first stdout line is JSON (\`{"port": 1234}\` or
  \`{"stdio": {...}}\` for an MCP server).

## The module

\`src/app.tsx\` default-exports one \`defineApp(...)\` from \`@adea-ai/app-sdk\`:

\`\`\`tsx
import { defineApp, fullWidth, view } from '@adea-ai/app-sdk'
import { Package } from '@lucide/solid'

export default defineApp({
  id: 'me.example.my-app',
  name: 'My app',
  description: 'One line for the App Library.',
  icon: Package,
  layout: fullWidth,
  surface: 'dev',
  main: view(() => import('./main'), 'Main'),
})
\`\`\`

\`id\` must match the manifest and \`surface\` is always \`'dev'\` for an app you add.

Views use \`@adea-ai/ui\` components (\`Button\`, \`Card\`, \`Badge\`, \`Text\`, \`Heading\`, ...) and the
App SDK hooks from \`@adea-ai/app-sdk\`: \`useAppHost()\`, \`useAppStorage()\`, \`useAppSettings()\`,
\`useAppSetting(key)\`, \`useAppSecrets()\`, \`useNotify()\`, \`useClipboard()\`, \`useOpenExternal()\`,
\`useProject()\`, \`useSidecar()\`, \`useSidecarFetch()\`, \`useAssetUrl()\` and \`useAppActive()\`. Use toasts
(\`useNotify()\`), never inline alerts or banners. Write "ADEA" in capitals in UI copy.

## Slots: where an app shows up

| Slot | Definition field | Adds |
| --- | --- | --- |
| \`app.main\` | \`main\` | A view of its own, opened from the rail |
| \`rail.item\` | \`railLabel\`, \`icon\` | Its rail button |
| \`view.sidebar\` / \`view.utilities\` | \`sidebar\`, \`utilities\` + \`layout\` | Side panels beside its view |
| \`home.widget\` | \`widgets\` | Cards on Home |
| \`settings.page\` | \`settingsPages\`, \`settings\` | Pages in Settings |
| \`agent.pane\` | \`agentPane\` | Content in the primary agent pane |
| \`kanban.card\` | \`slots['kanban.card']\` | Every task card on the Kanban board, as a component tree (data, not code: see the SDK README) |
| \`topbar.end\` | \`slots['topbar.end']\` | Up to 3 top-bar buttons, each running one of the app's \`commands\`, the only place a command shows (no Search entry, no keyboard shortcut) (\`scope: 'app'\` shows it only on the app's own view) |
| \`files.icon\` | \`slots['files.icon']\` | Icons for files and folders by name or extension, from ADEA's icon set (Catppuccin names) |

An app with no \`main\` can still add widgets, settings pages or slots.

## Sharing

In App Library, the Share button on an app you made saves it as a package (\`<id>-<version>.tar.gz\`
and its \`.sha256\`). Anyone can install it from a link to that file with Install from link; a team can
list it in its own catalog; a GitHub or GitLab.com release with the \`adea-app\` topic lists it in
everyone's App Library, and the community catalog takes apps by merge request.

## Checking your work

- The App Library lists the app under Installed; a broken module is skipped and the rest of ADEA
  keeps working. The window's developer console names what failed.
- Keep the app small: ADEA loads it when its view or a contribution first shows.
`
