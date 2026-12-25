/**
 * How the shell mounts an app's views, and the shell pieces apps compose their content from.
 *
 * `AppRegion` loads one region of an app (main, sidebar or utilities) on first mount, shows the
 * whole-view LoadingBar meanwhile (the loading rule: a bar for whole views, spinners inline), and
 * gives it the app's host. A region that fails to load shows an empty state with "Try again"
 * instead of taking the frame down with it, so one broken app never breaks the shell.
 * `AppView` does the same for one contribution (a Home widget, a Settings
 * page). `KeptAppRegions` mounts the `keepMounted` apps' main regions and keeps each one, hidden, once it
 * has shown; `createAppModes` gives each app the mode another app opened it in (`modeOf`).
 * `useWidgetFrame` is a Home widget body's card.
 *
 * The re-exports below are the building blocks every Adea view uses. Apps import them from here so
 * they match the rest of Adea without knowing where each lives in `@adea-ai/ui`.
 */
import { EmptyState } from '@adea-ai/ui/components/ui/empty'
import { LoadingBar } from '@adea-ai/ui/components/ui/progress'
import { createComponent } from '@solidjs/web'
import type { JSX } from '@solidjs/web'
import {
  createContext,
  createMemo,
  createSignal,
  Errored,
  For,
  Loading,
  onSettled,
  Show,
  untrack,
  useContext,
  type Accessor,
  type Component,
} from 'solid-js'

import { APP_VIEW_ATTRIBUTE } from './app-stylesheet'
import type { AppDefinition, AppViewLoader } from './define'
import { AppHostProvider, type AppHost } from './host'
import type { RegisteredApp } from './registry'

export type AppRegionName = 'main' | 'sidebar' | 'utilities'

type Loaded = { component?: Component; failure?: string }

// One import per view loader for the life of the page: remounts reuse the finished import, and
// a loader two apps share (Tasks beside Agent and Virtual) loads, and draws, as one view. A failed
// import is not kept: the next mount, or the connection coming back, loads it again.
const loaded = new Map<AppViewLoader, ReturnType<typeof createSignal<Loaded>>>()
const started = new Map<AppViewLoader, Promise<void>>()

const errorText = (error: unknown): string =>
  error instanceof Error ? error.message : String(error)

function viewState(loader: AppViewLoader) {
  let state = loaded.get(loader)
  if (!state) {
    state = createSignal<Loaded>({})
    loaded.set(loader, state)
  }
  return state
}

function preloadView(loader: AppViewLoader | undefined): Promise<void> {
  if (!loader) return Promise.resolve()
  const state = viewState(loader)
  let promise = started.get(loader)
  if (!promise) {
    if (untrack(state[0]).failure !== undefined) state[1]({})
    promise = Promise.resolve()
      .then(loader)
      .then(
        (component) => {
          state[1]({ component })
        },
        (error: unknown) => {
          started.delete(loader)
          console.error('A view did not load', error)
          state[1]({ failure: errorText(error) })
        }
      )
    started.set(loader, promise)
  }
  return promise
}

/** Starts loading a region ahead of its first mount (hover preloads, idle prefetch). */
export function preloadAppRegion(
  app: AppDefinition,
  region: AppRegionName = 'main'
): Promise<void> {
  return preloadView(app[region])
}

export type AppViewProps = Readonly<{
  app: AppDefinition
  host: AppHost
  /** What this view is within the app (`main`, `widget:usage`); one import per app and view. */
  view: string
  load: AppViewLoader | undefined
  /** Shown while the view loads; the whole-view LoadingBar by default. */
  loading?: () => JSX.Element
  /** Shown when the view failed, for the reason given; an empty state by default. */
  failed?: (reason: string) => JSX.Element
}>

/**
 * One lazy view of an app (a region, a Home widget, a Settings page, a utility pane) under the
 * app's host. A view that fails to load, or throws while it draws, shows an empty state with "Try
 * again" instead of taking the frame down with it, so one broken app never breaks the shell; the
 * error's own words go to the console. One that failed to load is also loaded again when it is
 * opened again.
 */
export function AppView(props: AppViewProps) {
  const installed = () => (props.app as Partial<RegisteredApp>).origin === 'installed'
  const state = (): Loaded =>
    props.load ? viewState(props.load)[0]() : { failure: `it has no ${props.view} view` }
  const load = () => void preloadView(props.load)
  const failed = (reason: string, detail: string, retry: () => void) =>
    props.failed?.(reason) ?? (
      <EmptyState
        title={`${props.app.name} couldn't open`}
        detail={props.load ? detail : 'This version of the app has nothing to show here.'}
        announceAs="alert"
        {...(props.load ? { action: retry, actionLabel: 'Try again' } : {})}
      />
    )
  onSettled(() => {
    load()
    // Only a view that failed has anything to load again.
    window.addEventListener('online', load)
    return () => window.removeEventListener('online', load)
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
            {(component) => (
              <Errored
                fallback={(error, reset) => {
                  console.error(`${props.app.name} (${props.view}) stopped`, error())
                  return failed(errorText(error()), 'Something in it stopped working.', reset)
                }}
              >
                {installed() ? (
                  // An installed app's stylesheet is scoped to this element (app-stylesheet.ts);
                  // `display: contents` keeps it out of the layout.
                  <div class="contents" {...{ [APP_VIEW_ATTRIBUTE]: props.app.id }}>
                    {createComponent(component, {})}
                  </div>
                ) : (
                  createComponent(component, {})
                )}
              </Errored>
            )}
          </Show>
        }
      >
        {(reason) => failed(reason, 'It did not load. Check your connection.', load)}
      </Show>
    </AppHostProvider>
  )
}

export type AppRegionProps = Readonly<{
  app: AppDefinition
  region?: AppRegionName
  host: AppHost
  /** Shown while the region loads; the whole-view LoadingBar by default. */
  loading?: () => JSX.Element
}>

/** Mounts one region of an app (main, sidebar or utilities). */
export function AppRegion(props: AppRegionProps) {
  const region = () => props.region ?? 'main'
  return (
    <AppView
      app={props.app}
      host={props.host}
      view={region()}
      load={props.app[region()]}
      {...(props.loading ? { loading: props.loading } : {})}
    />
  )
}

/** What a Home widget tells the card's header. Everything is optional. */
export type AppWidgetHeader = Readonly<{
  /** A figure at the header's end (open items). */
  count?: number
  /** The count is a call to act: drawn as the accent badge. */
  urgent?: boolean
  /** Items the card had no room for, drawn as `+N`. */
  hidden?: number
  /** What the title opens, for its tooltip; the title is plain text without `onOpen`. */
  opens?: string
  onOpen?: () => void
  /** A control beside the count (a view toggle). */
  action?: JSX.Element
  /** The body's data is on its way: the card draws placeholder rows and keeps only the title. */
  pending?: boolean
}>

/** The card a Home widget's body sits in. */
export type AppWidgetFrame = Readonly<{
  /** How many list rows the card has room for now. */
  rows: Accessor<number>
  /** The header for the body's current state; read again whenever what it reads changes. */
  header(header: Accessor<AppWidgetHeader>): void
}>

const WidgetFrameContext = createContext<AppWidgetFrame | undefined>(undefined)

export function AppWidgetFrameProvider(props: { frame: AppWidgetFrame; children: JSX.Element }) {
  return <WidgetFrameContext value={props.frame}>{props.children}</WidgetFrameContext>
}

/** The card a widget body is drawn in (Home provides it). */
export function useWidgetFrame(): AppWidgetFrame {
  const frame = useContext(WidgetFrameContext)
  if (!frame) throw new Error('useWidgetFrame: no Home widget card above this view')
  return frame
}

export type KeptAppRegionsProps = Readonly<{
  /** The `keepMounted` apps that may show now; one that leaves (turned off) is unmounted. */
  apps: readonly AppDefinition[]
  /** The app on screen, or undefined while none of these is. */
  showing: string | undefined
  /** Apps to mount, hidden, before they first show: a panel asked for over another view. */
  wake?: readonly string[]
  host: (app: AppDefinition) => AppHost
  /** Shown while a region loads or suspends; the whole-view LoadingBar by default. */
  loading?: (app: AppDefinition) => JSX.Element
}>

/**
 * The `keepMounted` apps' main regions. Each mounts the first time it shows (or is woken) and then
 * stays, hidden with `data-kept-hidden` while another view shows, in the order they first mounted.
 * The hidden attribute is the frame's styling hook: it skips the view (no paint, hits or focus)
 * but keeps its layout, so showing it again restyles nothing. Each region has its own loading
 * boundary, so one that suspends never takes a kept one out of the document.
 */
export function KeptAppRegions(props: KeptAppRegionsProps) {
  const mounted = createMemo<readonly AppDefinition[]>((previous = []) => {
    const wanted = new Set([props.showing, ...(props.wake ?? [])])
    const kept = previous.filter((app) => props.apps.includes(app))
    const added = props.apps.filter((app) => wanted.has(app.id) && !kept.includes(app))
    return added.length > 0 || kept.length !== previous.length ? [...kept, ...added] : previous
  })
  return (
    <For each={mounted()}>
      {(app) => (
        <div
          class="workspace-view-keepalive"
          data-kept-hidden={props.showing === app.id ? undefined : ''}
        >
          <Loading fallback={props.loading?.(app) ?? <LoadingBar label={`Loading ${app.name}`} />}>
            <AppRegion
              app={app}
              host={props.host(app)}
              loading={props.loading ? () => props.loading?.(app) : undefined}
            />
          </Loading>
        </div>
      )}
    </For>
  )
}

/**
 * The mode each app is in: the one the open app asks of it (`modeOf`), taken only while the app
 * shows. A hidden kept app keeps the mode it last showed in, so leaving Kanban for another view
 * never rebuilds Agent in its other mode behind it.
 */
export function createAppModes(
  input: Readonly<{
    /** The app whose region is on screen, or undefined while none is. */
    showing: Accessor<string | undefined>
    /** The mode the open app asks of another app, when it is a mode of one. */
    requested: Accessor<AppDefinition['modeOf']>
  }>
): (id: string) => string | undefined {
  const modes = createMemo<Readonly<Record<string, string | undefined>>>((previous = {}) => {
    const shown = input.showing()
    if (shown === undefined) return previous
    const requested = input.requested()
    const mode = requested?.app === shown ? requested.mode : undefined
    return shown in previous && previous[shown] === mode ? previous : { ...previous, [shown]: mode }
  })
  return (id) => modes()[id]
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
