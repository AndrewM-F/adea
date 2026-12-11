/**
 * Installed apps run in Adea's page and use Adea's own copies of Solid and the SDK, so a signal
 * from an app and a signal from the shell are the same kind of thing, context flows across, and an
 * app ships only its own code. The host publishes those modules once on a global; an app built
 * with `@adea-ai/app-sdk/vite` reads them from there instead of bundling them.
 *
 * Only what is listed here is shared. Anything else an app imports (icons, its own helpers, more
 * `@adea-ai/ui` components) is bundled into the app, still running on the shared Solid.
 */
import { defineApp, type AppDefinition } from './define'

/** The modules an app must not bundle. Keep in step with the SDK major (`sdk` in adea-app.json). */
export const SHARED_MODULE_SPECIFIERS = Object.freeze([
  'solid-js',
  '@solidjs/web',
  '@adea-ai/app-sdk',
  '@adea-ai/app-sdk/define',
  '@adea-ai/app-sdk/host',
  '@adea-ai/app-sdk/settings',
  '@adea-ai/app-sdk/shell',
] as const)

export type SharedModuleSpecifier = (typeof SHARED_MODULE_SPECIFIERS)[number]

/** The SDK major this host serves. An app built for another major is refused at load. */
export const APP_SDK_MAJOR = 1

export const SHARED_MODULES_GLOBAL = '__adeaAppShared'

export type SharedModules = Readonly<
  Record<SharedModuleSpecifier, Readonly<Record<string, unknown>>>
>

/** Module URLs being loaded, each waiting for its module to announce its default export. */
const pending = new Map<string, (module: unknown) => void>()

/**
 * Called by an installed app's entry (the `@adea-ai/app-sdk/vite` build adds the call) with its
 * own URL and its default export. Only a URL the host is loading is answered.
 */
function announce(url: unknown, definition: unknown): void {
  if (typeof url !== 'string') return
  pending.get(url)?.({ default: definition })
}

/** Publishes the host's modules for installed apps. Call once, before the first app loads. */
export function exposeSharedModules(modules: SharedModules): void {
  const target = globalThis as Record<string, unknown>
  if (target[SHARED_MODULES_GLOBAL]) return
  Object.defineProperty(target, SHARED_MODULES_GLOBAL, {
    value: Object.freeze({
      major: APP_SDK_MAJOR,
      modules: Object.freeze({ ...modules }),
      announce,
    }),
    enumerable: false,
    writable: false,
    configurable: false,
  })
}

export class AppModuleError extends Error {}

const ANNOUNCE_TIMEOUT_MS = 20_000

/**
 * Runs a module through a `<script type="module">` and resolves with what its entry announced.
 * A script element rather than `import()`: the URL is only known at run time, and a module
 * script needs no opaque dynamic import in the host's code.
 */
function importByScript(url: string): Promise<unknown> {
  const absolute = new URL(url, globalThis.location?.href).href
  return new Promise((resolve, reject) => {
    const script = document.createElement('script')
    const done = () => {
      clearTimeout(timer)
      pending.delete(absolute)
      script.remove()
    }
    const timer = setTimeout(() => {
      done()
      reject(new AppModuleError('the module did not announce itself'))
    }, ANNOUNCE_TIMEOUT_MS)
    pending.set(absolute, (module) => {
      done()
      resolve(module)
    })
    script.type = 'module'
    script.src = absolute
    script.addEventListener('error', () => {
      done()
      reject(new AppModuleError('the module did not load'))
    })
    document.head.append(script)
  })
}

/**
 * Loads an installed app's module (served by the desktop host after its files were verified) and
 * checks what it exports. The id must match the manifest the installer verified. `importModule`
 * is for tests.
 */
export async function loadAppModule(
  url: string,
  expected: Readonly<{ id: string; sdk: number }>,
  importModule: (url: string) => Promise<unknown> = importByScript
): Promise<AppDefinition> {
  if (expected.sdk !== APP_SDK_MAJOR)
    throw new AppModuleError(`built for app SDK ${expected.sdk}; this Adea serves ${APP_SDK_MAJOR}`)
  const module = (await importModule(url)) as { default?: AppDefinition } | null | undefined
  if (!module?.default || typeof module.default !== 'object')
    throw new AppModuleError('the module has no default export from defineApp')
  const definition = defineApp(module.default)
  if (definition.id !== expected.id)
    throw new AppModuleError(`the module defines ${definition.id}, not ${expected.id}`)
  if (definition.shellDrawn) throw new AppModuleError('only built-in apps can be shell-drawn')
  return definition
}
