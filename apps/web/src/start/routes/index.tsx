import { Show } from 'solid-js'
import { ClientOnly, createFileRoute } from '@tanstack/solid-router'
import { createServerOnlyFn } from '@tanstack/solid-start'
import { getRequestHeader } from '@tanstack/solid-start/server'

import { EarlyAccessNotice } from '../../components/early-access-notice'
import { isDesktopRuntime, startRendererStorageCarryOver } from '../../lib/desktop-bridge'
import { startDevControlBridge } from '../../lib/dev-control-bridge'
import { startExternalLinkHandoff } from '../../lib/desktop-external-links'
import { ENTRY_ACCESS_HEADER } from '../http-policy.ts'
import { workspaceMount } from '../workspace-mount-lazy'
import { LoadingIndicator } from '@adea-ai/app-ui/components/loading-indicator'

function Loading() {
  return (
    <main class="conventional-workspace conventional-workspace--loading" aria-busy="true">
      <LoadingIndicator label="Opening workspace" />
    </main>
  )
}

// The desktop app and local development render the workspace here. The deployed site is Octy
// alone: the worker sends its root to Today, and its build carries no workspace at all.
const WorkspaceMount = workspaceMount(Loading)

/**
 * Runs `task` when the browser is idle, or a second later where requestIdleCallback is missing
 * (WebKit). The timeout bounds the wait on a busy renderer.
 */
function whenIdle(task: () => void): void {
  if (typeof requestIdleCallback === 'function') requestIdleCallback(task, { timeout: 1000 })
  else setTimeout(task, 1000)
}

// Packaged desktop only: the workspace sits four lazy chunks below this route
// (mount, navigation entry, desktop entry), and each one is otherwise found only
// after the one above it has loaded and rendered. Starting all of them together
// lets them download in parallel. An import() also evaluates its module, so the
// three wait for an idle browser, after first paint. The specifiers match the
// lazy boundaries, so the module map deduplicates the later imports. The
// build-time constant lets the server and web builds drop these imports.
declare const __ADEA_DESKTOP_COMPONENTS__: boolean
if (__ADEA_DESKTOP_COMPONENTS__ && !import.meta.env.SSR && isDesktopRuntime()) {
  whenIdle(() => {
    void import('../workspace-mount')
    void import('../../components/workspace-navigation-entry')
    void import('../../components/desktop-workspace-entry')
  })
  startRendererStorageCarryOver()
  startExternalLinkHandoff()
  if (import.meta.env.DEV) startDevControlBridge()
}

/**
 * Runs only during the server render. The worker entry already applied the
 * account allowlist for this document and forwarded the decision on an
 * internal header; a denied account keeps the original early-access document
 * instead of an invented authorization UX. In-app client navigations were
 * admitted with the document and therefore render the workspace.
 *
 * The desktop shell serves this same route from loopback and authenticates
 * through the desktop principal instead of the browser allowlist, so the
 * server-only check is skipped there.
 */
const readEntryAccess = createServerOnlyFn(() => {
  const value = getRequestHeader(ENTRY_ACCESS_HEADER)
  return value === 'denied' ? 'denied' : 'allowed'
})

export const Route = createFileRoute('/')({
  loader: () => {
    // A client-side rerun (a same-route navigation such as switching between
    // two workspaces with the same scene) was admitted with the document; the
    // server-only reader throws in the browser, which took down the root.
    if (isDesktopRuntime() || !import.meta.env.SSR) return { denied: false }
    return readEntryAccess() === 'denied' ? { denied: true } : { denied: false }
  },
  component: WorkspaceRoute,
})

function WorkspaceRoute() {
  const access = Route.useLoaderData()
  return (
    <Show when={!access().denied} fallback={<EarlyAccessNotice />}>
      <ClientOnly fallback={<Loading />}>
        <WorkspaceMount />
      </ClientOnly>
    </Show>
  )
}
