# @adea-ai/app-sdk

Build apps for [Adea](https://adea.dev): the views that open in Adea's App Library.

- `defineApp()` describes an app: its id, name, icon, view, settings, commands and slots. The permissions it asks for are listed in `adea-app.json` (`permissions`).
  `keepMounted: true` keeps its view mounted, hidden, once it has shown (`useAppActive()` says when it is on screen); `modeOf` makes an app open another app's view in a mode (`useAppMode()`).
- `@adea-ai/app-sdk/host` is what a running app may use: its project, granted services, sidecar state and settings.
- `@adea-ai/app-sdk/shell` and `@adea-ai/app-sdk/settings-page` are the shell pieces Adea's own views use, so an installed app looks native.
- `@adea-ai/app-sdk/vite` builds an app into the single ES module an install loads. Solid, the SDK, the common `@adea-ai/ui` components (button, input, switch, select, badge, card, list rows, tooltip, empty state, settings, page, sidebar nav, ...) and the icons Adea draws come from the running Adea, not from your bundle; any other `@lucide/solid` icon is bundled.
- `@adea-ai/app-sdk/sidecar` is for the app's sidecar process: `readAppSettings`, `readAppStorage`, `readAppSecret`, and `serveStdioLaunches` / `relayStdioLaunch` to offer agents a stdio MCP server without putting secrets on a command line.

```ts
// vite.config.ts
import { defineConfig } from 'vite'
import solid from '@solidjs/vite-plugin'
import { adeaApp } from '@adea-ai/app-sdk/vite'

export default defineConfig({ plugins: [solid(), adeaApp({ entry: 'src/app.ts' })] })
```

```ts
// src/app.ts
import { defineApp, fullWidth, view } from '@adea-ai/app-sdk/define'
import { NotebookPen } from '@lucide/solid'

export default defineApp({
  id: 'example.notes',
  name: 'Notes',
  description: 'Quick notes next to your project.',
  icon: NotebookPen,
  surface: 'dev',
  layout: fullWidth,
  main: view(() => import('./notes-view'), 'NotesView'),
})
```

The build writes one ES module, `dist/app/main.js`, and any CSS the app imports as `dist/app/main.css`.

Settings may also be declared in `adea-app.json` (`"settings": [...]`, the same fields as `defineApp`). A `secret` field is kept in the OS credential store: the view can set or clear it (`host.secrets`), and only the sidecar reads it, from `ADEA_APP_SECRET_<KEY>`; call `host.restartSidecar()` after a change. A sidecar of an app granted `mcp-server` runs without its view, so agents get its server. The view reaches its own sidecar with `host.sidecarFetch('/path')` (the ready line's `port` and `token`), its own package files with `host.assetUrl('assets/x.svg')`, and the clipboard with `host.clipboard` (`clipboard-read` / `clipboard-write`).

An app can also add to other views. `widgets` are cards on Home (`id`, `title`, `icon`, `body`; `defaultShown`, `defaultColumn`); a widget body reads its card with `useWidgetFrame()` from `@adea-ai/app-sdk/shell` and sets the card's header (`count`, `urgent`, `onOpen`, `action`) through `frame.header(...)`. `settingsPages` are pages in Settings (`id`, `label`, `group`, `icon`, `description`, `body`); an app's `settings` fields get a page of their own without one. Each lazy `body` loads when its card or page first shows, under the app's host. An app that only adds widgets, settings pages or slots needs no `main`. Home, Settings and the App Library are built-in apps too (`system: true`): they are part of the frame and never listed in the App Library.

An app can also redraw part of Adea's own views through `slots`, each a component tree: plain data, not code, so it works the same for an app in a sandboxed frame. `slots['kanban.card']` replaces every task card on the Kanban board. Its nodes are `stack` (`direction`, `gap`, `align`, `children`), exactly one `title` (the button that opens the task), `text` (`variant`, `tone`, `lines`), `badge` (`variant`), `avatar`, `button` (`action: 'open' | 'start'`, `label`) and `divider`; any node but `title` and `divider` can take `when: '<field>'` to show only when the task has it. Words are fixed text or `{ field }`, one of `title`, `objective`, `priority`, `kind`, `project`, `assignee` and `state`; `priority` and `kind` badges take Adea's own colour and icon. Adea checks the tree when the app registers (at most 64 nodes, 6 levels, 120 characters a text) and draws it with its own components; Start shows only where the board allows it. When several apps fill a slot, the one installed or updated last draws it.

Two slots take plain data instead of a tree. `slots['topbar.end']` lists up to 3 buttons, `{ command, label, scope? }`, at the end of Adea's top bar: Adea draws each with the app's icon and the label as its tooltip, and pressing it runs that one of the app's `commands` (in its frame for a downloaded app). Search lists every command of an app that is turned on, and a command's `shortcut` (`mod+shift+y`) runs it while the app is open. It needs Ctrl, Alt, ⌘ or a function key, and never replaces a shortcut of Adea or one that edits text. `scope: 'app'` shows the button only while the app's own view is open; the default is everywhere. `slots['files.icon']` maps names to icons in Adea's file lists: `fileNames` (`{ 'justfile': 'just' }`), `fileExtensions` without the dot (`{ 'mdx': 'markdown-mdx' }`) and `folderNames` (`{ 'infra': 'folder-server' }`), at most 500 in all. Each value names an icon of Adea's set (the Catppuccin icon theme's names); a name the set lacks falls back to Adea's own choice. An app's mapping goes before Adea's; when two apps map the same name, the one installed last wins.

To list an app in the App Library, publish its archive and SHA-256 file in a public GitHub or GitLab.com release and add the `adea-app` repository topic. Commit `adea-app.json` at the repository root and include it in the archive. The App Library indexes the release URL, and installs download from your repository. Third-party apps appear under **Third-party**. Their views run in a sandbox limited to the permissions the person allows, and installing one asks the person to trust the publisher the first time. See [Publish an App Library package](https://adea.dev/docs/cookbook/publish-an-app-library-package/).

License: Apache-2.0
