/**
 * How the shell mounts an app's regions, and the shell pieces apps compose their content from.
 *
 * `AppRegion` loads one region of an app (main, sidebar or utilities) on first mount, shows the
 * whole-view LoadingBar meanwhile (the loading rule: a bar for whole views, spinners inline), and
 * gives it the app's host. A region that fails to load shows an empty state with the reason
 * instead of taking the frame down with it, so one broken app never breaks the shell.
 *
 * The re-exports below are the building blocks every Adea view uses. Apps import them from here so
 * they match the rest of Adea without knowing where each lives in `@adea-ai/ui`.
 */
import { EmptyState } from '@adea-ai/ui/components/ui/empty'
import { LoadingBar } from '@adea-ai/ui/components/ui/progress'
import { createComponent } from '@solidjs/web'
import type { JSX } from '@solidjs/web'
import { createSignal, onSettled, Show, type Component } from 'solid-js'

import type { AppDefinition } from './define'
import { AppHostProvider, type AppHost } from './host'

export type AppRegionName = 'main' | 'sidebar' | 'utilities'

type Loaded = { component?: Component; failure?: string }

// One import per app region for the life of the page: remounts reuse the finished import.
const loaded = new Map<string, ReturnType<typeof createSignal<Loaded>>>()
const started = new Map<string, Promise<void>>()

function regionState(app: AppDefinition, region: AppRegionName) {
  const key = `${app.id}:${region}`
  let state = loaded.get(key)
  if (!state) {
    state = createSignal<Loaded>({})
    loaded.set(key, state)
  }
  return { key, state }
}

/** Starts loading a region ahead of its first mount (hover preloads, idle prefetch). */
export function preloadAppRegion(
  app: AppDefinition,
  region: AppRegionName = 'main'
): Promise<void> {
  const loader = app[region]
  if (!loader) return Promise.resolve()
  const { key, state } = regionState(app, region)
  let promise = started.get(key)
  if (!promise) {
    promise = Promise.resolve()
      .then(loader)
      .then(
        (component) => {
          state[1]({ component })
        },
        (error: unknown) => {
          state[1]({ failure: error instanceof Error ? error.message : String(error) })
        }
      )
    started.set(key, promise)
  }
  return promise
}

export type AppRegionProps = Readonly<{
  app: AppDefinition
  region?: AppRegionName
  host: AppHost
  /** Shown while the region loads; the whole-view LoadingBar by default. */
  loading?: () => JSX.Element
}>

export function AppRegion(props: AppRegionProps) {
  const region = () => props.region ?? 'main'
  const state = () => regionState(props.app, region()).state[0]()
  onSettled(() => {
    void preloadAppRegion(props.app, region())
  })
  return (
    <AppHostProvider host={props.host}>
      <Show
        when={state().failure}
        keyed
        fallback={
          <Show
            when={state().component}
            keyed
            fallback={props.loading?.() ?? <LoadingBar label={`Loading ${props.app.name}`} />}
          >
            {(component) => createComponent(component, {})}
          </Show>
        }
      >
        {(failure) => (
          <EmptyState
            title={`${props.app.name} couldn't open`}
            detail={failure}
            announceAs="alert"
          />
        )}
      </Show>
    </AppHostProvider>
  )
}

export {
  Page,
  PageHeader,
  PageHeaderActions,
  PageHeaderContent,
  PageHeaderDescription,
  PageHeaderTitle,
  PageSection,
} from '@adea-ai/ui/components/layout/page'
export {
  SidebarNav,
  SidebarNavButton,
  SidebarNavContent,
  SidebarNavFooter,
  SidebarNavHeader,
  SidebarNavItem,
  SidebarNavLabel,
  SidebarNavRow,
  SidebarNavSection,
  SidebarNavTitle,
} from '@adea-ai/ui/components/layout/sidebar-nav'
export { EmptyState } from '@adea-ai/ui/components/ui/empty'
export { LoadingBar } from '@adea-ai/ui/components/ui/progress'
export { Spinner } from '@adea-ai/ui/components/ui/spinner'
export { Button } from '@adea-ai/ui/components/ui/button'
