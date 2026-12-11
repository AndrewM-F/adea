# @adea-ai/app-sdk

Build apps for [Adea](https://adea.dev): the views that open in Adea's App Library.

- `defineApp()` describes an app: its id, name, icon, view, settings and the permissions it asks for.
- `@adea-ai/app-sdk/host` is what a running app may use: its project, granted services, sidecar state and settings.
- `@adea-ai/app-sdk/shell` and `@adea-ai/app-sdk/settings-page` are the shell pieces Adea's own views use, so an installed app looks native.
- `@adea-ai/app-sdk/vite` builds an app into the single ES module an install loads. Solid and the SDK come from the running Adea, not from your bundle.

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

The build writes one ES module, `dist/app/main.js`.

An installed app ships as a signed package with an `adea-app.json` manifest. Apps run in Adea's window with the permissions the person granted at install.

License: Apache-2.0
