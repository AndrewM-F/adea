import { Show } from 'solid-js'
import { ClientOnly, createFileRoute } from '@tanstack/solid-router'
import { createServerOnlyFn } from '@tanstack/solid-start'
import { getRequestHeader } from '@tanstack/solid-start/server'

import { EarlyAccessNotice } from '../../components/early-access-notice'
import { isDesktopRuntime, startRendererStorageCarryOver } from '../../lib/desktop-bridge'
import { startDevControlBridge } from '../../lib/dev-control-bridge'
import { startDropGuard } from '../../lib/desktop-drop-guard'
import { startExternalLinkHandoff } from '../../lib/desktop-external-links'
import { ENTRY_ACCESS_HEADER } from '../http-policy.ts'
import { workspaceMount } from '../workspace-mount-lazy'
import { WorkspaceEntryLoading } from '../../components/workspace-entry-loading'
import { afterFirstPaint } from '../../lib/startup-marks'

// The desktop app and local development render the workspace here. The deployed site is Octy
// alone: the worker sends its root to /home, and its build carries no workspace at all.
const WorkspaceMount = workspaceMount(WorkspaceEntryLoading)

// Packaged desktop only: warm the workspace shell after the loading placeholder
// has painted, so the document's first frame is not held behind parsing the
// next lazy chunks. The chosen app region is warmed by workspace-entry from the
// stored rail preference; loading both Agent and Home here would fetch a view
// the launch does not open. The specifiers match the lazy boundaries, so the
// module map deduplicates the later imports.
declare const __ADEA_DESKTOP_COMPONENTS__: boolean
if (__ADEA_DESKTOP_COMPONENTS__ && !import.meta.env.SSR && isDesktopRuntime()) {
  startRendererStorageCarryOver()
  startExternalLinkHandoff()
  startDropGuard()
  if (import.meta.env.DEV) startDevControlBridge()
  afterFirstPaint(() => {
    void import('../workspace-mount').catch(() => undefined)
    void import('../../components/workspace-navigation-entry').catch(() => undefined)
    void import('../../components/desktop-workspace-entry').catch(() => undefined)
  })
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
      <ClientOnly fallback={<WorkspaceEntryLoading />}>
        <WorkspaceMount />
      </ClientOnly>
    </Show>
  )
}
