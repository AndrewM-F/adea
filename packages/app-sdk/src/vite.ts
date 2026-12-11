/**
 * Vite plugin for building an installable Adea app:
 *
 *   // vite.config.ts
 *   import solid from '@solidjs/vite-plugin'
 *   import { adeaApp } from '@adea-ai/app-sdk/vite'
 *   export default defineConfig({ plugins: [solid(), adeaApp({ entry: 'src/app.tsx' })] })
 *
 * It builds one ES module (`dist/app/main.js`) and replaces every shared module (Solid, the SDK)
 * with a reader of the host's copy, so the app never carries its own Solid. `@lucide/solid` is
 * partly shared: the icons the host draws come from it, any other is bundled into the app. The entry announces
 * its app to the host that loads it. The export names come from a static table, so building an
 * app needs neither Solid nor @adea-ai/ui installed.
 *
 * CSS the app imports is emitted beside the module as `dist/app/main.css`; the host links it while
 * the app is loaded and removes it on uninstall. Adea's own Tailwind build never scans an app, so
 * an app that uses Tailwind classes compiles them into that file itself: a stylesheet with
 * `@import 'tailwindcss/theme' theme(reference)`, `@import 'tailwindcss/utilities' source(none)` and
 * `@source './'`, built with Tailwind's PostCSS or Vite plugin. Leave out Tailwind's preflight and
 * theme output: the host's base styles and variables already apply, and a second copy would
 * restyle the whole window.
 */
import { resolve } from 'node:path'
import type { Plugin } from 'vite'

import { SHARED_MODULE_EXPORTS } from './shared-module-exports'
import {
  PARTIALLY_SHARED,
  SHARED_MODULE_SPECIFIERS,
  SHARED_MODULES_GLOBAL,
  type SharedModuleSpecifier,
} from './shared-modules'

const PREFIX = '\0adea-shared:'
/** The app's own copy of a partly shared module, for the names the host doesn't share. */
const OWN = 'adea-own:'
/** The generated entry; lib mode resolves the entry against the root, so match its name. */
const ENTRY_NAME = '__adea-app-entry__'
const ENTRY = `\0${ENTRY_NAME}`

export type AdeaAppPluginOptions = Readonly<{
  /** The module whose default export is the app's `defineApp(...)`. */
  entry: string
  /** Output folder inside the package; `app` by default, so the entry is `app/main.js`. */
  outDir?: string
}>

export function adeaApp(options: AdeaAppPluginOptions): Plugin {
  const shared = new Set<string>(SHARED_MODULE_SPECIFIERS)
  let root = process.cwd()
  return {
    name: 'adea-app',
    enforce: 'pre',
    config() {
      return {
        build: {
          target: 'es2022',
          outDir: `dist/${options.outDir ?? 'app'}`,
          emptyOutDir: true,
          cssCodeSplit: false,
          lib: {
            entry: ENTRY_NAME,
            formats: ['es'],
            fileName: () => 'main.js',
            cssFileName: 'main',
          },
          rolldownOptions: {
            output: { codeSplitting: false },
            // Reading a shared export the app never uses does nothing: drop those reads.
            treeshake: { propertyReadSideEffects: false },
          },
        },
      }
    },
    configResolved(config) {
      root = config.root
    },
    async resolveId(id) {
      if (id === ENTRY_NAME || id.endsWith(`/${ENTRY_NAME}`) || id.endsWith(`\\${ENTRY_NAME}`))
        return ENTRY
      // Resolved from the app's root: the importer is the virtual shared module.
      if (id.startsWith(OWN))
        return this.resolve(id.slice(OWN.length), resolve(root, 'index.js'), { skipSelf: true })
      return shared.has(id) ? `${PREFIX}${id}` : null
    },
    load(id) {
      // The built entry hands its app to the host that is loading it (shared-modules.ts).
      if (id === ENTRY)
        return [
          `import app from ${JSON.stringify(resolve(root, options.entry))};`,
          `globalThis[${JSON.stringify(SHARED_MODULES_GLOBAL)}]?.announce?.(import.meta.url, app);`,
          'export default app;',
        ].join('\n')
      if (!id.startsWith(PREFIX)) return null
      const specifier = id.slice(PREFIX.length) as SharedModuleSpecifier
      const names = SHARED_MODULE_EXPORTS[specifier].filter((name) =>
        /^[A-Za-z_$][\w$]*$/.test(name)
      )
      const read = `globalThis[${JSON.stringify(SHARED_MODULES_GLOBAL)}]?.modules?.[${JSON.stringify(specifier)}]`
      return [
        `const shared = ${read};`,
        `if (!shared) throw new Error(${JSON.stringify(`Adea did not share ${specifier}`)});`,
        ...names.map((name) => `export const ${name} = shared[${JSON.stringify(name)}];`),
        // Names declared above win over the star export; any other comes from the app's own copy.
        ...(PARTIALLY_SHARED.has(specifier)
          ? [`export * from ${JSON.stringify(`${OWN}${specifier}`)};`]
          : ['export default shared.default;']),
      ].join('\n')
    },
  }
}
