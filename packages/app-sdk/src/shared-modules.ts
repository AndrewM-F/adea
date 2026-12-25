/**
 * Installed apps run in Adea's page and use Adea's own copies of Solid and the SDK, so a signal
 * from an app and a signal from the shell are the same kind of thing, context flows across, and an
 * app ships only its own code. The host publishes those modules once on a global; an app built
 * with `@adea-ai/app-sdk/vite` reads them from there instead of bundling them.
 *
 * Only what is listed here is shared. Anything else an app imports (icons, its own helpers, the
 * `@adea-ai/ui` components not listed) is bundled into the app, still running on the shared Solid.
 */
import { scopeAppStylesheet } from './app-stylesheet'
import { defineApp, type AppDefinition } from './define'

/** The modules an app must not bundle. Keep in step with the SDK major (`sdk` in adea-app.json). */
export const SHARED_MODULE_SPECIFIERS = Object.freeze([
  'solid-js',
  '@solidjs/web',
  '@adea-ai/app-sdk',
  '@adea-ai/app-sdk/define',
  '@adea-ai/app-sdk/host',
  '@adea-ai/app-sdk/settings',
  '@adea-ai/app-sdk/settings-page',
  '@adea-ai/app-sdk/shell',
  // Icons the window already ships on their own; an app bundles any other (PARTIALLY_SHARED).
  '@lucide/solid',
  // The @adea-ai/ui components installed apps use most, so an app doesn't bundle its own copy.
  '@adea-ai/ui/components/ui/button',
  '@adea-ai/ui/components/ui/empty',
  '@adea-ai/ui/components/ui/spinner',
  '@adea-ai/ui/components/ui/progress',
  '@adea-ai/ui/components/ui/input',
  '@adea-ai/ui/components/ui/native-select',
  '@adea-ai/ui/components/ui/switch',
  '@adea-ai/ui/components/ui/badge',
  '@adea-ai/ui/components/ui/status-chip',
  '@adea-ai/ui/components/ui/typography',
  '@adea-ai/ui/components/ui/toggle-group',
  '@adea-ai/ui/components/ui/alert',
  '@adea-ai/ui/components/ui/tooltip',
  '@adea-ai/ui/components/ui/select',
  '@adea-ai/ui/components/ui/checkbox',
  '@adea-ai/ui/components/ui/textarea',
  '@adea-ai/ui/components/ui/label',
  '@adea-ai/ui/components/ui/skeleton',
  '@adea-ai/ui/components/ui/item',
  '@adea-ai/ui/components/ui/card',
  '@adea-ai/ui/components/ui/separator',
  '@adea-ai/ui/components/ui/text-link',
  '@adea-ai/ui/components/composites/settings',
  '@adea-ai/ui/components/composites/action-button',
  '@adea-ai/ui/components/composites/list-row',
  '@adea-ai/ui/components/layout/page',
  '@adea-ai/ui/components/layout/sidebar-nav',
] as const)

export type SharedModuleSpecifier = (typeof SHARED_MODULE_SPECIFIERS)[number]

/**
 * Shared modules whose table lists some of their exports: an app reads those from the host and
 * bundles the rest from its own copy (`@lucide/solid` has thousands of icons; the host shares the
 * ones it already draws).
 */
export const PARTIALLY_SHARED: ReadonlySet<SharedModuleSpecifier> = new Set(['@lucide/solid'])

/** The SDK major this host serves. An app built for another major is refused at load. */
export const APP_SDK_MAJOR = 1

export const SHARED_MODULES_GLOBAL = '__adeaAppShared'

export type SharedModules = Readonly<
  Record<SharedModuleSpecifier, Readonly<Record<string, unknown>>>
>

/** Module URLs being loaded, each waiting for its module to announce its default export. */
const pending = new Map<string, (module: unknown) => void>()
/**
 * Each module URL's load, kept unless it failed. A window runs a module URL once: an app loaded
 * again under the same URL (safe mode turned off, removed and installed again), or by two loads at
 * the same time, never announces a second time.
 */
const loads = new Map<string, Promise<unknown>>()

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
 * script needs no opaque dynamic import in the host's code. A module that throws while it runs is
 * reported on the window, never on its script, so an error from the module's own folder ends the
 * wait instead of leaving every app after it waiting for the timeout.
 */
function importByScript(url: string): Promise<unknown> {
  const absolute = new URL(url, globalThis.location?.href).href
  const known = loads.get(absolute)
  if (known) return known
  const folder = new URL('.', absolute).href
  const loading = new Promise<unknown>((resolve, reject) => {
    const script = document.createElement('script')
    const done = () => {
      clearTimeout(timer)
      pending.delete(absolute)
      globalThis.removeEventListener('error', failed)
      script.remove()
    }
    const failed = (event: ErrorEvent) => {
      if (!event.filename?.startsWith(folder)) return
      done()
      reject(new AppModuleError(`the module failed: ${event.message}`))
    }
    const timer = setTimeout(() => {
      done()
      reject(new AppModuleError('the module did not announce itself'))
    }, ANNOUNCE_TIMEOUT_MS)
    pending.set(absolute, (module) => {
      done()
      resolve(module)
    })
    globalThis.addEventListener('error', failed)
    script.type = 'module'
    script.src = absolute
    script.addEventListener('error', () => {
      done()
      reject(new AppModuleError('the module did not load'))
    })
    document.head.append(script)
  })
  loads.set(absolute, loading)
  loading.catch(() => loads.delete(absolute))
  return loading
}

/** `dev.example` for `dev.example.notes`: the reverse-DNS part an installed id's publisher owns. */
const publisherOf = (id: string) => id.slice(0, Math.max(0, id.lastIndexOf('.')))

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
    throw new AppModuleError(`built for app SDK ${expected.sdk}; this ADEA serves ${APP_SDK_MAJOR}`)
  const module = (await importModule(url)) as { default?: AppDefinition } | null | undefined
  if (!module?.default || typeof module.default !== 'object')
    throw new AppModuleError('the module has no default export from defineApp')
  const definition = defineApp(module.default)
  if (definition.id !== expected.id)
    throw new AppModuleError(`the module defines ${definition.id}, not ${expected.id}`)
  // Shell panels (the search palette) are Adea's own; an installed app keeps to its regions.
  if (definition.panels?.length) throw new AppModuleError('only built-in apps open shell panels')
  // A mode opens another app's view, so it may only name an app from the same publisher.
  if (definition.modeOf && publisherOf(definition.modeOf.app) !== publisherOf(definition.id))
    throw new AppModuleError(
      `a mode can only open an app of the same publisher, not ${definition.modeOf.app}`
    )
  if (definition.surface !== 'dev')
    throw new AppModuleError(`installed apps use the dev surface, not ${definition.surface}`)
  return definition
}

/** Marks the `<style>` the host adds for an installed app's stylesheet (`app/main.css`). */
const APP_STYLESHEET_ATTRIBUTE = 'data-adea-app-stylesheet'

/**
 * Adds an installed app's stylesheet (served by the desktop host beside its module), replacing the
 * one an earlier version added. Its rules are scoped to the app's own views (`scopeAppStylesheet`),
 * so an app's utilities never restyle Adea's chrome. Await it before the module loads so the
 * app's first paint is styled.
 */
export async function attachAppStylesheet(
  id: string,
  url: string,
  doc: Document = document,
  fetchText: (url: string) => Promise<string> = (target) =>
    fetch(target).then((response) => {
      if (!response.ok) throw new Error(`${target} answered ${response.status}`)
      return response.text()
    })
): Promise<void> {
  const css = scopeAppStylesheet(await fetchText(url), id, url)
  detachAppStylesheet(id, doc)
  const style = doc.createElement('style')
  style.textContent = css
  style.setAttribute(APP_STYLESHEET_ATTRIBUTE, id)
  doc.head.append(style)
}

/** Removes an installed app's stylesheet (on uninstall, or before adding a new version's). */
export function detachAppStylesheet(id: string, doc: Document = document): void {
  for (const element of doc.head.querySelectorAll(`[${APP_STYLESHEET_ATTRIBUTE}]`))
    if (element.getAttribute(APP_STYLESHEET_ATTRIBUTE) === id) element.remove()
}
