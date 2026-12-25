import { dismissSurface, LoadFailure, loadSucceeded } from '@adea-ai/app-ui/lib/lazy-surface'
import { createSignal, onSettled, Show, type Component } from 'solid-js'
import { type JSX } from '@solidjs/web'
import { createComponent } from '@solidjs/web'

/**
 * Deferred component loader for the workspace entry points.
 * The owning Start route is browser-only. Load on mount, never during SSR;
 * the module-level promise deduplicates imports without nested Suspense
 * reveal delays.
 *
 * The loaded component lives at module scope with the promise it belongs to. A
 * second mount (the route can remount its component subtree while router state
 * settles) must observe the finished import instead of waiting on its own,
 * per-instance, never-to-be-resolved copy of that promise.
 *
 * A failed import is not remembered: it costs the mount that asked for it (a
 * toast, and the surface closes), and the next mount loads again. Only an
 * `essential` component, one the app is nothing without, re-throws, so the
 * route's error component takes over. It throws from a reactive branch: a throw
 * in the component body would only be evaluated once, before the import settled.
 */
export type DeferredComponent<Props extends object> = Component<Props> & {
  /** Starts the import ahead of the first mount (idempotent). A failure is left to the mount. */
  preload(): Promise<void>
}

export type DeferredOptions<Props extends object> = {
  loading?: () => JSX.Element
  ssr?: boolean
  /** The app is nothing without this component: a failure is the route's to show. */
  essential?: boolean
  /** Closes the surface for its opener; see `LazyOptions` in `lazy-surface`. */
  dismiss?: (props: Props) => void
  /** Nobody asks for this component, so a failure is silent. */
  quiet?: boolean
}

export default function lazyComponent<Props extends object>(
  load: () => Promise<Component<Props>>,
  options: DeferredOptions<Props> = {}
): DeferredComponent<Props> {
  const [loaded, setLoaded] = createSignal<{ component?: Component<Props> }>({})
  let loading: Promise<void> | undefined

  function start(): Promise<void> {
    return (loading ??= Promise.resolve()
      .then(load)
      .then(
        (component) => {
          setLoaded({ component })
          loadSucceeded(load)
        },
        (error: unknown) => {
          loading = undefined
          throw error
        }
      ))
  }

  function DeferredComponent(props: Props) {
    const [failure, setFailure] = createSignal<{ error: unknown }>()
    let mounted = true
    const begin = () => {
      setFailure(undefined)
      start().catch((error: unknown) => {
        if (!mounted) return
        console.warn('A part of ADEA did not load.', error)
        setFailure({ error })
      })
    }
    // Mount-only: a server render never starts the browser import.
    onSettled(() => {
      begin()
      return () => {
        mounted = false
      }
    })

    return (
      <Show
        when={loaded().component}
        keyed
        fallback={
          <Show when={failure()} keyed fallback={options.loading?.() ?? null}>
            {(failed) => {
              if (options.essential) throw failed.error
              return (
                <LoadFailure
                  part={load}
                  open={(props as { open?: boolean }).open}
                  quiet={options.quiet}
                  retry={begin}
                  dismiss={() => dismissSurface(props, options.dismiss)}
                />
              )
            }}
          </Show>
        }
      >
        {(component) => createComponent(component, props)}
      </Show>
    )
  }
  return Object.assign(DeferredComponent, {
    preload: () => start().catch(() => undefined),
  })
}
