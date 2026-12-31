import lazyComponent from './lazy-component'
import { WorkspaceEntryLoading } from './workspace-entry-loading'
import { isDesktopRuntime } from '../lib/desktop-bridge'
import { builtInApps, registerBuiltInApps } from '@adea-ai/apps/registry'
import { homeOpensOnLaunch } from '@adea-ai/workspace-ui/home-open-on-launch'
import { readRailPreferences } from '@adea-ai/workspace-ui/rail-preferences'
import { resolveWorkspaceApp } from '@adea-ai/workspace-ui/workspace-apps'
import type { WorkspaceShellProps } from '@adea-ai/apps/services'

// Apps are listed from the SDK registry; the built-in ones register once, here or in the shell.
registerBuiltInApps()

// Only the desktop build retains the native entry; the web build defines this
// false and drops the import below. Unit tests run without the define.
declare const __ADEA_DESKTOP_COMPONENTS__: boolean
const desktopComponents =
  typeof __ADEA_DESKTOP_COMPONENTS__ !== 'undefined' && __ADEA_DESKTOP_COMPONENTS__

// Warm the chunks the mounted lane is about to need. Without this, the boot
// path is a waterfall: the navigation chunk finishes, renders, mounts, and only
// then starts fetching the view chunk underneath it. The specifiers match the
// lazy boundaries inside workspace-navigation exactly (an app's own region
// loader, called here directly so the SDK's shell module stays off the boot
// path), so the module map deduplicates the work — firing now just lets the
// view chunk download in parallel instead of a render cycle later.
if (typeof window !== 'undefined') {
  const params = new URLSearchParams(window.location.search)
  void import('./workspace-navigation-entry').catch(() => undefined)
  // The desktop entry is the largest boot chunk and the navigation entry only
  // requests it once it renders; start it now so both download in parallel.
  if (desktopComponents && isDesktopRuntime())
    void import('./desktop-workspace-entry').catch(() => undefined)
  const roomDesigner = params.get('roomDesigner')
  const characterDesigner = params.get('characterDesigner')
  const designerActive =
    (roomDesigner !== null && roomDesigner !== '0') ||
    (characterDesigner !== null && characterDesigner !== '0')
  const opensOnHome =
    params.get('app') === 'home' ||
    (!params.get('app') &&
      !params.get('view') &&
      !params.get('channel') &&
      !params.get('task') &&
      !designerActive &&
      homeOpensOnLaunch(() => window.localStorage))
  // The dev view keeps its single dynamic boundary in workspace-navigation
  // (scripts/checks/dev-view-boundary.test.ts), so it is not warmed here.
  const preferences = readRailPreferences(() => window.localStorage)
  const requested =
    params.get('app') ?? (designerActive ? 'virtual' : params.get('view')) ?? 'agent'
  const destination = resolveWorkspaceApp(preferences, requested)
  let homeWarm: Promise<unknown> | undefined
  if (opensOnHome) {
    homeWarm = Promise.resolve(builtInApps.find((app) => app.id === 'home')?.main?.())
  } else if (requested !== 'library' && destination?.id === 'virtual') {
    void Promise.resolve(destination.definition.main?.()).catch(() => undefined)
    if (roomDesigner !== null && roomDesigner !== '0')
      void import('./room-designer-entry').catch(() => undefined)
    if (characterDesigner !== null && characterDesigner !== '0')
      void import('./character-designer-entry').catch(() => undefined)
  } else if (requested !== 'library' && destination?.id === 'agent') {
    void Promise.resolve(destination.definition.main?.()).catch(() => undefined)
  }
  // Agent view is the fallback surface every lane can reach: once the predicted
  // view is on the wire, warm it during idle so the first switch renders
  // instantly. On the Agent path itself the import already ran above and this
  // deduplicates. On Home-on-launch, wait until Home's module finishes loading
  // so an early idle slot cannot evaluate Agent ahead of Home's first render.
  const idle =
    typeof requestIdleCallback === 'function'
      ? requestIdleCallback
      : (run: () => void) => setTimeout(run, 2_000)
  const agent = resolveWorkspaceApp(preferences, 'agent')
  const scheduleAgentFallback = () => {
    if (agent?.id === 'agent')
      idle(() => void Promise.resolve(agent.definition.main?.()).catch(() => undefined))
  }
  if (homeWarm) void homeWarm.then(scheduleAgentFallback, scheduleAgentFallback)
  else scheduleAgentFallback()
}

// The workspace entry stays a deferred chunk: a failed import surfaces as the
// route's recoverable error component (pinned by start/browser/entry.e2e.ts).
const WorkspaceNavigationEntry = lazyComponent(
  () => import('./workspace-navigation-entry').then(({ WorkspaceNavigationEntry: Entry }) => Entry),
  { loading: () => <WorkspaceEntryLoading />, essential: true }
)

export function WorkspaceEntry({
  virtual,
  virtualProps,
  characterDesigner,
  roomDesigner,
}: Readonly<{
  virtual: boolean
  virtualProps: WorkspaceShellProps
  /** Mount the character designer inside the global workspace container. */
  characterDesigner?: boolean
  /** Mount the dedicated room designer scene beside global workspace navigation. */
  roomDesigner?: boolean
}>) {
  return (
    <WorkspaceNavigationEntry
      characterDesigner={characterDesigner}
      roomDesigner={roomDesigner}
      virtual={virtual}
      virtualProps={virtualProps}
    />
  )
}
