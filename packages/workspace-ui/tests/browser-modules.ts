/**
 * Preloaded for this package's tests, which share one process.
 *
 * `@tanstack/solid-query` decides once, when it is first imported, whether it runs in a browser: is
 * there a `window`? A test file without a DOM that happened to import it first made it a server for
 * every file after it, and there a query says nothing of a read that is pending or failed. So it is
 * loaded here with a `window`, whichever file comes first.
 */
const page = globalThis as { window?: unknown }
const placeholder = page.window === undefined
if (placeholder) page.window = globalThis
await import('@tanstack/solid-query')
if (placeholder) delete page.window

// Solid caches the template from the first render across files. A cloned image can
// still resolve its src against that first window, even after it was unregistered.
// On about:blank Happy DOM dispatches error synchronously for root-relative assets.
const { GlobalRegistrator } = await import('@happy-dom/global-registrator')
const register = GlobalRegistrator.register.bind(GlobalRegistrator)
GlobalRegistrator.register = (options) => register({ url: 'http://localhost/', ...options })
