// Builds an app of @adea-ai/ui's interactive components with the adeaApp plugin (in memory) and
// checks every name the compiled code imports from a shared module is one the host shares. A name
// missing from the table fails an installed app at build time (or, worse, reads undefined).
import { expect, test } from 'bun:test'
import { fileURLToPath } from 'node:url'

import solid from '@solidjs/vite-plugin'
import { build, type Plugin } from 'vite'

import { SHARED_MODULE_EXPORTS } from '../../src/shared-module-exports'
import {
  PARTIALLY_SHARED,
  SHARED_MODULE_SPECIFIERS,
  type SharedModuleSpecifier,
} from '../../src/shared-modules'
import { adeaApp } from '../../src/vite'

const shared = new Set<string>(SHARED_MODULE_SPECIFIERS)
const IMPORT = /import\s*\{([^}]*)\}\s*from\s*["']([^"']+)["']/g

/** Collects `import { a, b as c } from '<shared>'` names from every compiled module. */
function collectImports(seen: Map<string, Set<string>>): Plugin {
  return {
    name: 'collect-shared-imports',
    enforce: 'post',
    transform(code) {
      for (const match of code.matchAll(IMPORT)) {
        const specifier = match[2]!
        if (!shared.has(specifier)) continue
        const names = seen.get(specifier) ?? new Set<string>()
        for (const part of match[1]!.split(',')) {
          const name = part
            .trim()
            .split(/\s+as\s+/)[0]!
            .trim()
          if (name && !name.startsWith('type ')) names.add(name)
        }
        seen.set(specifier, names)
      }
      return null
    },
  }
}

test('every helper the compiled ui components import is shared', async () => {
  const seen = new Map<string, Set<string>>()
  const root = fileURLToPath(new URL('../fixtures', import.meta.url))
  await build({
    root,
    configFile: false,
    logLevel: 'silent',
    resolve: { conditions: ['solid', 'browser', 'development'] },
    plugins: [solid(), adeaApp({ entry: 'ui-components-app.tsx' }), collectImports(seen)],
    build: { write: false },
  })
  const web = seen.get('@solidjs/web')
  expect(web?.size ?? 0).toBeGreaterThan(5)
  const missing: string[] = []
  for (const [specifier, names] of seen)
    // A partly shared module (icons) bundles what it doesn't share: nothing is missing there.
    if (!PARTIALLY_SHARED.has(specifier as SharedModuleSpecifier))
      for (const name of names)
        if (!SHARED_MODULE_EXPORTS[specifier as SharedModuleSpecifier].includes(name))
          missing.push(`${specifier}: ${name}`)
  expect(missing).toEqual([])
}, 60_000)
