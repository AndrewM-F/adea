import type { CapabilitySnapshot, DevCapability, DevUtilityPane } from '@adea-ai/types/dev-runtime'
import { sameScope } from '@adea-ai/types/dev-runtime-scope'
import '@adea-ai/app-ui/dev-view.css'
import { cn } from '@adea-ai/app-ui/lib/utils'
import { ActionButton } from '@adea-ai/ui/components/composites/action-button'
import { createNoticeToast } from '@adea-ai/app-ui/lib/notify'
import { Heading } from '@adea-ai/ui/components/ui/typography'
import {
  SideRail,
  SideRailContent,
  SideRailItem,
  SideRailSection,
} from '@adea-ai/ui/components/layout/side-rail'
import { Maximize2, Minimize2, RotateCcw, X } from '@lucide/solid'
import { For, Show, Loading, createEffect, createMemo, onCleanup } from 'solid-js'
import { lazy } from '@adea-ai/app-ui/lib/lazy-surface'

import { createShownResource } from './shown-resource'
import { createDevUtilityFenceSource, isDevUtilityContextChanged } from './utility-context'
import type { DevUtilityContextReader } from './utility-context'
import { hasDevUtilitySession } from './utility-context'
import type { CanonicalRuntimeBinding } from './utility-context'
import type { SharedDevUtilityOwner } from './utility-owner'
import { defaultRightUtilitySize, utilityItems } from './utility-model'
import { UtilityResizeHandle } from './utility-resize-handle'
import type { HistorySessionTarget } from './history/session-history-section'
import { LoadingBar } from '@adea-ai/ui/components/ui/progress'

const BrowserPane = lazy(() =>
  import('./browser/browser-pane').then((module) => ({ default: module.BrowserPane }))
)
const DevicesPane = lazy(() =>
  import('./devices/devices-pane').then((module) => ({ default: module.DevicesPane }))
)
const ActivityPane = lazy(() =>
  import('./resources/activity-pane').then((module) => ({ default: module.ActivityPane }))
)
const HarnessStatusSection = lazy(() =>
  import('./agents/harness-status-section').then((module) => ({
    default: module.HarnessStatusSection,
  }))
)
const MachinesSection = lazy(() =>
  import('./machines/machines-section').then((module) => ({ default: module.MachinesSection }))
)
const SessionHistorySection = lazy(() =>
  import('./history/session-history-section').then((module) => ({
    default: module.SessionHistorySection,
  }))
)

const paneCapabilities: Partial<Record<DevUtilityPane, DevCapability>> = {
  browser: 'dev.browser.read',
  devices: 'dev.device.read',
  agents: 'dev.session.read',
  history: 'dev.session.read',
}

function scopeKey(context: ReturnType<DevUtilityContextReader>): string | undefined {
  const scope = context.scope
  if (!scope || context.runtime.state().status !== 'ready') return undefined
  return JSON.stringify([context.revision, scope.accountId, scope.workspaceId, scope.runtimeNodeId])
}

/**
 * Lazy cross-view host for the existing Dev utility panes. The Dev center,
 * projection, terminal, and editor are not part of this render boundary.
 */
export function SharedDevUtilityHost(props: {
  owner: SharedDevUtilityOwner
  restoreFocusRef?: () => HTMLElement | undefined
  /** Select a session in the surrounding view; History's "Go to" and Resume, and Agents' Resume, use it. */
  onOpenSession?: (target: HistorySessionTarget) => void
}) {
  const context: DevUtilityContextReader = props.owner.context
  const fences = createDevUtilityFenceSource(context)
  onCleanup(() => fences.dispose())
  // Lasts until the layout reads again, so it stays until dismissed; Retry sits in the heading.
  createNoticeToast(
    () => {
      const state = props.owner.layoutLoadState()
      if (state === 'unavailable')
        return 'Saved layout settings could not load. Your current changes are kept for retry.'
      if (state === 'corrupt' || state === 'unsupported')
        return 'Stored layout settings could not be read. The original is kept for recovery.'
      return undefined
    },
    { key: 'utility-layout-storage', tone: 'warning', persistent: true }
  )
  const [capabilities] = createShownResource(
    () => scopeKey(context()),
    async (key): Promise<{ key: string; snapshot?: CapabilitySnapshot }> => {
      const fence = fences.capture('scope')
      if (!key || !fence || scopeKey(fence.context) !== key) return { key: key ?? '' }
      try {
        const snapshot = await fence.context.runtime.capabilitySnapshot(fence.context.scope!)
        if (!fence.isCurrent() || !sameScope(snapshot.scope, fence.context.scope)) return { key }
        return { key, snapshot }
      } catch (error) {
        if (isDevUtilityContextChanged(error)) return { key }
        return { key }
      }
    }
  )
  const currentKey = () => scopeKey(context())
  const expectedBinding = (): CanonicalRuntimeBinding | null => {
    const current = context()
    if (
      !hasDevUtilitySession(current) ||
      !current.scope ||
      !current.projectId ||
      !current.runtimeSessionId
    )
      return null
    return {
      scope: current.scope,
      projectId: current.projectId,
      runtimeSessionId: current.runtimeSessionId,
      sessionGeneration: current.sessionGeneration!,
      worktreeId: current.worktreeId,
    }
  }
  const capabilityOf = (pane: DevUtilityPane) => {
    const capability = paneCapabilities[pane]
    const result = capabilities()
    if (!capability || !result || result.key !== currentKey()) return undefined
    const snapshot = result.snapshot
    const granted = snapshot?.granted.includes(capability)
    const unavailable = snapshot?.unavailable.find((item) => item.capability === capability)
    return granted === undefined
      ? undefined
      : { granted, ...(unavailable?.reason ? { reason: unavailable.reason } : {}) }
  }
  const paneItems = () =>
    utilityItems
      .filter((item) => item.side === 'right')
      .toSorted((a, b) => {
        const preferences = props.owner.utilityPreferences()
        return (
          (preferences.find((entry) => entry.pane === a.pane)?.order ?? 0) -
          (preferences.find((entry) => entry.pane === b.pane)?.order ?? 0)
        )
      })
  const visiblePane = () =>
    props.owner.utilityPreferences().find((item) => item.side === 'right' && item.visible)
  // Memos, so a width change (a new preferences object on every resize step) never re-runs the
  // pane body: only a different pane, or the runtime coming and going, re-creates it.
  const selected = createMemo(() => visiblePane()?.pane ?? 'browser')
  const visibleSize = createMemo(() => visiblePane()?.size ?? defaultRightUtilitySize)
  // The width is a free number of pixels, so it is set as a custom property, not a class.
  let aside: HTMLElement | undefined
  createEffect(visibleSize, (size) => {
    aside?.style.setProperty('--dev-utility-size', `${size}px`)
  })
  const title = () => paneItems().find((item) => item.pane === selected())?.title ?? 'Utilities'
  const runtimeReady = createMemo(() => context().runtime.state().status === 'ready')
  const fullWidthLabel = () =>
    visiblePane()?.fullWidth ? 'Restore utility pane' : 'Expand utility pane'

  const paneBody = (selectedPane: DevUtilityPane) => {
    const pane =
      selectedPane in PANE_TITLES ? (selectedPane as keyof typeof PANE_TITLES) : 'history'
    const placeholder = (runtimeUnavailable: boolean) => (
      <ProviderState
        title={PANE_TITLES[pane]}
        capability={paneCapabilities[pane]}
        state={capabilityOf(pane)}
        runtimeUnavailable={runtimeUnavailable}
      />
    )
    if (!runtimeReady()) return placeholder(true)
    if (pane === 'browser') return <BrowserPane context={context} />
    if (pane === 'devices') return <DevicesPane context={context} />
    if (pane === 'agents')
      return (
        <Loading fallback={<LoadingBar label={`Loading ${PANE_TITLES[pane]}`} />}>
          {/* One scroller for the three sections: the panel content area clips, so without it the
              Add machine form and the activity list run past the pane with no way to reach them. */}
          <div class="dev-agents-pane">
            <HarnessStatusSection
              context={context}
              {...(props.onOpenSession ? { onOpenSession: props.onOpenSession } : {})}
            />
            <MachinesSection context={context} />
            <ActivityPane context={context} />
          </div>
        </Loading>
      )
    return (
      <Loading fallback={<LoadingBar label={`Loading ${PANE_TITLES[pane]}`} />}>
        <SessionHistorySection
          context={context}
          {...(props.onOpenSession ? { onOpenSession: props.onOpenSession } : {})}
        />
      </Loading>
    )
  }

  return (
    <aside
      class={cn('dev-utility dev-utility--right dev-utility--open', {
        'dev-utility--cross-view-full': visiblePane()?.fullWidth,
      })}
      ref={(element) => (aside = element)}
      id="dev-utility-right"
      aria-label="Shared developer utilities"
    >
      <SideRail collapsed aria-label="Right utility panes">
        <SideRailContent tabindex="0">
          <SideRailSection label="Utilities">
            <For each={paneItems()}>
              {(item) => {
                const Icon = item.icon
                return (
                  <SideRailItem
                    as="button"
                    type="button"
                    label={item.title}
                    aria-label={item.title}
                    aria-controls="dev-utility-panel-right"
                    active={selected() === item.pane}
                    onClick={() => props.owner.showUtilityPane(item.pane, expectedBinding())}
                  >
                    <Icon aria-hidden="true" />
                  </SideRailItem>
                )
              }}
            </For>
          </SideRailSection>
        </SideRailContent>
      </SideRail>
      <section
        id="dev-utility-panel-right"
        aria-labelledby="dev-utility-heading-right"
        class="dev-utility-panel"
      >
        <div class="dev-utility-panel__heading">
          <Heading
            as="h2"
            size="subsection"
            id="dev-utility-heading-right"
            data-utility-panel-title=""
          >
            {title()}
          </Heading>
          <Show when={props.owner.layoutLoadState() === 'unavailable'}>
            <ActionButton
              type="button"
              variant="ghost"
              size="icon-sm"
              tooltip="Retry layout settings"
              aria-label="Retry layout settings"
              onClick={() => props.owner.retryLayoutStorage()}
            >
              <RotateCcw aria-hidden="true" />
            </ActionButton>
          </Show>
          <ActionButton
            type="button"
            variant="ghost"
            size="icon-sm"
            tooltip={fullWidthLabel()}
            aria-label={fullWidthLabel()}
            aria-expanded={(visiblePane()?.fullWidth ?? false) ? 'true' : 'false'}
            onClick={() =>
              props.owner.setUtilityPaneFullWidth(
                selected(),
                !visiblePane()?.fullWidth,
                expectedBinding()
              )
            }
          >
            <Show when={visiblePane()?.fullWidth} fallback={<Maximize2 aria-hidden="true" />}>
              <Minimize2 aria-hidden="true" />
            </Show>
          </ActionButton>
          <ActionButton
            type="button"
            variant="ghost"
            size="icon-sm"
            tooltip="Collapse utility sidebar"
            aria-label="Collapse utility sidebar"
            onClick={() => {
              props.owner.collapseRightUtility(expectedBinding())
              requestAnimationFrame(() => props.restoreFocusRef?.()?.focus())
            }}
          >
            <X aria-hidden="true" />
          </ActionButton>
        </div>
        {/* Positioned, so a pane's loading bar runs along the top of the pane's own area. */}
        <div class="dev-utility-panel__content relative">
          <Loading fallback={<LoadingBar label="Loading pane" />}>{paneBody(selected())}</Loading>
        </div>
      </section>
      <Show when={visiblePane() && !visiblePane()?.fullWidth}>
        <UtilityResizeHandle
          side="right"
          size={visibleSize()}
          onResize={(size) => props.owner.setUtilityPaneSize(selected(), size, expectedBinding())}
        />
      </Show>
    </aside>
  )
}

const PANE_TITLES = {
  browser: 'Browser',
  devices: 'Devices',
  agents: 'Agents',
  history: 'History',
} as const

function ProviderState(props: {
  title: string
  capability?: DevCapability
  state?: { granted: boolean; reason?: string }
  runtimeUnavailable?: boolean
}) {
  return (
    <p class="dev-pane-state__line" role="status">
      <Show
        when={!props.runtimeUnavailable}
        fallback={`${props.title} is unavailable because the runtime is not connected.`}
      >
        <Show
          when={props.state}
          fallback={`${props.title} is available once this device’s runtime is running.`}
        >
          <Show
            when={props.state!.granted}
            fallback={`${props.title} is not available on this device.`}
          >
            {`${props.title} is connected.`}
          </Show>
        </Show>
      </Show>
    </p>
  )
}
