import { foldSearchText } from '@adea-ai/ui/lib/text'
import { InputGroup, InputGroupAddon, InputGroupInput } from '@adea-ai/ui/components/ui/input-group'
import { Heading } from '@adea-ai/ui/components/ui/typography'
import { ActionButton } from '@adea-ai/ui/components/composites/action-button'
import { ArrowLeft, ArrowRight, Check, Download, GripVertical, Plus, Search } from '@lucide/solid'
import { createEffect, createMemo, createSignal, For, Loading, Show } from 'solid-js'
import { lazy } from '@adea-ai/app-ui/lib/lazy-surface'
import { Dynamic } from '@solidjs/web'
import type { AppPackage, AppPackagesLibraryService, AppPackagesState } from './app-packages'
import type { AppPackagesControls } from './app-packages-section'
import type { CortanaAddOnLibraryService } from './cortana-add-on'
import type { RailPreferencesV1 } from './rail-preferences'
import {
  allWorkspaceApps,
  enabledWorkspaceApps,
  opensView,
  orderedWorkspaceApps,
  type WorkspaceApp,
  type WorkspaceAppId,
} from './workspace-apps'

type RailDropPosition = 'after' | 'before'

/** What a search finds the Cortana add-on by. */
const CORTANA_ADD_ON = 'Cortana add-on'
const CORTANA_ADD_ON_FOLDED = foldSearchText(CORTANA_ADD_ON)

// The add-on card and its registry stay off the App Library route's static graph: they load
// when the Add-ons section renders, and the route budget measures only static imports.
const AppPackagesSection = lazy(() =>
  import('./app-packages-section').then((module) => ({ default: module.AppPackagesSection }))
)
// An installed app's badge and tile actions come with the section's chunk, which is loaded
// whenever there are installed apps to show them for.
const InstalledAppTileExtras = lazy(() =>
  import('./app-packages-section').then((module) => ({
    default: module.InstalledAppTileExtras,
  }))
)
const CortanaAddOnCard = lazy(() =>
  import('./cortana-add-on-card').then((module) => ({ default: module.CortanaAddOnCard }))
)

/**
 * One launchpad tile (the KiroCrew library pattern): the app's mark and its
 * name, with the sidebar toggle riding the icon's top-right corner and Open as
 * the tile's own action. Installed apps get a compact action row straddling the
 * bottom edge of the icon (Access, Share, Update, Uninstall) so tiles stay
 * compact and the move row keeps clean spacing.
 */
function AppLibraryTile(props: {
  app: WorkspaceApp
  enabled: boolean
  canMoveLeft: boolean
  canMoveRight: boolean
  reorderable: boolean
  dropTargetId?: WorkspaceAppId
  dropPosition?: RailDropPosition
  onDragOver(event: DragEvent): void
  onDrop(event: DragEvent): void
  onDragStart(id: WorkspaceAppId): void
  onDragEnd(): void
  onMove(direction: 'left' | 'right', control: HTMLButtonElement): void
  onOpen(id: WorkspaceAppId): void
  onSetEnabled(id: WorkspaceAppId, enabled: boolean, control: HTMLButtonElement): void
  /** The installed package behind the tile, for an app from an app source. */
  installed?: Readonly<{
    app: AppPackage
    sources: AppPackagesState['sources']
    controls: AppPackagesControls
  }>
}) {
  return (
    <div
      class="workspace-app-library__tile"
      data-app-id={props.app.id}
      data-enabled={props.enabled ? 'true' : 'false'}
      data-drop-target={props.dropTargetId === props.app.id ? 'true' : undefined}
      data-drop-position={props.dropTargetId === props.app.id ? props.dropPosition : undefined}
      draggable={props.reorderable ? 'true' : 'false'}
      onDragStart={(event) => {
        props.onDragStart(props.app.id)
        event.dataTransfer?.setData('text/plain', props.app.id)
        if (event.dataTransfer) event.dataTransfer.effectAllowed = 'move'
      }}
      onDragEnd={props.onDragEnd}
      onDragOver={props.onDragOver}
      onDrop={props.onDrop}
    >
      <div class="workspace-app-library__tile-media">
        <span class="workspace-app-library__tile-icon" aria-hidden="true">
          <Dynamic component={props.app.icon} />
        </span>
        <ActionButton
          variant={props.enabled ? 'default' : 'outline'}
          size="icon-xs"
          class="absolute -top-1.5 -end-1.5"
          aria-label={`${props.enabled ? 'Disable' : 'Enable'} ${props.app.name}`}
          tooltip={
            !opensView(props.app)
              ? `Turn ${props.app.name} ${props.enabled ? 'off' : 'on'}`
              : props.enabled
                ? `Remove ${props.app.name} from your sidebar`
                : `Add ${props.app.name} to your sidebar`
          }
          onClick={(event) => props.onSetEnabled(props.app.id, !props.enabled, event.currentTarget)}
        >
          <Show when={props.enabled} fallback={<Plus aria-hidden="true" />}>
            <Check aria-hidden="true" />
          </Show>
        </ActionButton>
        <Show when={props.installed}>
          {(installed) => (
            <div class="workspace-app-library__tile-actions">
              <Loading fallback={null}>
                <InstalledAppTileExtras part="actions" {...installed()} />
              </Loading>
            </div>
          )}
        </Show>
      </div>
      <Show
        when={props.enabled && opensView(props.app)}
        fallback={
          <span class="workspace-app-library__tile-name" title={props.app.name}>
            {props.app.name}
          </span>
        }
      >
        <ActionButton
          variant="ghost"
          size="sm"
          class="max-w-full min-w-0"
          data-tile-open=""
          aria-label={`Open ${props.app.name}`}
          tooltip={`Switch to ${props.app.name}`}
          onClick={() => props.onOpen(props.app.id)}
        >
          <span class="truncate">{props.app.name}</span>
        </ActionButton>
      </Show>
      <Show when={props.installed}>
        {(installed) => (
          <Loading fallback={null}>
            <InstalledAppTileExtras part="badge" {...installed()} />
          </Loading>
        )}
      </Show>
      <div class="workspace-app-library__reorder-actions flex items-center justify-center gap-1">
        <ActionButton
          variant="ghost"
          size="icon-xs"
          aria-label={`Move ${props.app.name} left`}
          tooltip={`Move ${props.app.name} left`}
          disabled={!props.canMoveLeft}
          onClick={(event) => props.onMove('left', event.currentTarget)}
        >
          <ArrowLeft aria-hidden="true" />
        </ActionButton>
        <ActionButton
          variant="ghost"
          size="icon-xs"
          // The grip drags like its card: same grab cursor, same active state.
          class="cursor-grab active:cursor-grabbing"
          aria-label={`Drag ${props.app.name} to reorder`}
          aria-description="Drag the app to reorder it. Use the Move left and Move right buttons to reorder without dragging."
          tooltip={`Drag ${props.app.name} to reorder`}
          disabled={!props.reorderable}
        >
          <GripVertical aria-hidden="true" />
        </ActionButton>
        <ActionButton
          variant="ghost"
          size="icon-xs"
          aria-label={`Move ${props.app.name} right`}
          tooltip={`Move ${props.app.name} right`}
          disabled={!props.canMoveRight}
          onClick={(event) => props.onMove('right', event.currentTarget)}
        >
          <ArrowRight aria-hidden="true" />
        </ActionButton>
      </div>
    </div>
  )
}

const positionFor = (event: DragEvent, tile: HTMLElement): RailDropPosition => {
  const bounds = tile.getBoundingClientRect()
  return event.clientX < bounds.left + bounds.width / 2 ? 'before' : 'after'
}

/** Build-owned apps, separate from the external extensions marketplace. */
export type AppLibraryPageProps = {
  focusSearchRequest: number
  focusSearchRequestHandled: number
  onFocusSearchRequestHandled(request: number): void
  preferences: RailPreferencesV1
  onReorder(id: WorkspaceAppId, targetId: WorkspaceAppId, position: RailDropPosition): string
  onSetEnabled(id: WorkspaceAppId, enabled: boolean): void
  onOpen(id: WorkspaceAppId): void
  onReset(): void
  /** The shell owns the search text and filter when it passes them; the page keeps its own otherwise. */
  search?: string
  onSearchChange?(value: string): void
  enabledOnly?: boolean
  onEnabledOnlyChange?(value: boolean): void
  /** Desktop-only: the Cortana add-on's lifecycle. Add-ons are Library entries with no rail view. */
  cortanaAddOn?: CortanaAddOnLibraryService
  /** Desktop-only: apps from the owner's app sources, installed on demand. */
  appPackages?: AppPackagesLibraryService
  onAppInstalled?(id: string): void
  onAppUpdated?(id: string): void
  onAppUninstalled?(id: string): void
}

export function AppLibraryPage(props: AppLibraryPageProps) {
  let searchInput: HTMLInputElement | undefined
  let grid: HTMLDivElement | undefined
  let enabledOnlyButton: HTMLButtonElement | undefined
  createEffect(
    () =>
      props.focusSearchRequest > props.focusSearchRequestHandled
        ? props.focusSearchRequest
        : undefined,
    (request) => {
      if (request === undefined || !searchInput) return
      searchInput.focus()
      props.onFocusSearchRequestHandled(request)
    }
  )
  const [localEnabledOnly, setLocalEnabledOnly] = createSignal(false)
  const [localSearch, setLocalSearch] = createSignal('')
  const enabledOnly = () => props.enabledOnly ?? localEnabledOnly()
  const setEnabledOnly = (next: boolean) => {
    setLocalEnabledOnly(next)
    props.onEnabledOnlyChange?.(next)
  }
  const search = () => props.search ?? localSearch()
  const setSearch = (next: string) => {
    setLocalSearch(next)
    props.onSearchChange?.(next)
  }
  const [draggingId, setDraggingId] = createSignal<WorkspaceAppId>()
  const [dropTargetId, setDropTargetId] = createSignal<WorkspaceAppId>()
  const [dropPosition, setDropPosition] = createSignal<RailDropPosition>()
  const [announcement, setAnnouncement] = createSignal('')
  const [packages, setPackages] = createSignal<AppPackagesState>()
  const [packageControls, setPackageControls] = createSignal<AppPackagesControls>()
  // One pass over the package list per state: the first installed entry per id, and the update count.
  const packageIndex = createMemo(() => {
    const installed = new Map<string, AppPackage>()
    let updates = 0
    for (const candidate of packages()?.apps ?? []) {
      if (!candidate.installed) continue
      if (!installed.has(candidate.id)) installed.set(candidate.id, candidate)
      if (candidate.updateAvailable) updates += 1
    }
    return { installed, updates }
  })
  /** The installed package behind a tile, when the app came from an app source. */
  const installedPackage = (app: WorkspaceApp) =>
    app.origin === 'installed' ? packageIndex().installed.get(app.id) : undefined
  const updateCount = () => packageIndex().updates
  // Each tile reads membership and the filtered length several times as the grid updates.
  const enabledIds = createMemo(
    () => new Set(enabledWorkspaceApps(props.preferences).map((app) => app.id))
  )
  // Membership for the packages section and foundBelow; findWorkspaceApp scans the whole list.
  const workspaceAppIds = createMemo(() => new Set<string>(allWorkspaceApps().map((app) => app.id)))
  const orderedApps = createMemo(() => orderedWorkspaceApps(props.preferences))
  const foldedQuery = createMemo(() => {
    const query = search().trim()
    return query === '' ? '' : foldSearchText(query)
  })
  const matchesFolded = (folded: string) => {
    const query = foldedQuery()
    return query === '' || folded.includes(query)
  }
  // Folded labels are kept across keystrokes, and only built once a search needs them.
  let searchableAppsFor: readonly WorkspaceApp[] | undefined
  let searchableAppsCache: readonly { app: WorkspaceApp; folded: string }[] = []
  const searchableApps = () => {
    const apps = orderedApps()
    if (searchableAppsFor !== apps) {
      searchableAppsFor = apps
      searchableAppsCache = apps.map((app) => ({
        app,
        folded: foldSearchText(`${app.name} ${app.description}`),
      }))
    }
    return searchableAppsCache
  }
  let searchableBelowFor: AppPackagesState | undefined
  let searchableBelowKnown: ReadonlySet<string> | undefined
  let searchableBelowCache: readonly { app: AppPackage; folded: string }[] = []
  const searchableBelow = () => {
    const state = packages()
    const known = workspaceAppIds()
    if (searchableBelowFor !== state || searchableBelowKnown !== known) {
      searchableBelowFor = state
      searchableBelowKnown = known
      const below: { app: AppPackage; folded: string }[] = []
      for (const app of state?.apps ?? []) {
        if (app.source === 'adea') continue
        if (app.installed && known.has(app.id)) continue
        below.push({
          app,
          folded: foldSearchText(`${app.name} ${app.publisher} ${app.description}`),
        })
      }
      searchableBelowCache = below
    }
    return searchableBelowCache
  }
  // The grid follows the complete stored order, including hidden entries.
  // Filtering changes only what is rendered; it never replaces the order with
  // a partial list that could discard apps the user cannot currently see.
  const tiles = createMemo(() => {
    const query = foldedQuery()
    const apps = orderedApps()
    const enabled = enabledOnly() ? enabledIds() : undefined
    if (query === '') return enabled ? apps.filter((app) => enabled.has(app.id)) : apps.slice()
    const result: WorkspaceApp[] = []
    for (const entry of searchableApps()) {
      if (enabled && !enabled.has(entry.app.id)) continue
      if (entry.folded.includes(query)) result.push(entry.app)
    }
    return result
  })
  /** Whether the search finds something below the grid: an app to install, or the add-on. */
  const foundBelow = () => {
    if (enabledOnly()) return false
    if (props.cortanaAddOn !== undefined && matchesFolded(CORTANA_ADD_ON_FOLDED)) return true
    const query = foldedQuery()
    return searchableBelow().some(({ folded }) => query === '' || folded.includes(query))
  }
  const move = (id: WorkspaceAppId, direction: 'left' | 'right', control: HTMLButtonElement) => {
    const restoreFocus = document.activeElement === control
    const apps = tiles()
    const index = apps.findIndex((app) => app.id === id)
    const target = apps[index + (direction === 'left' ? -1 : 1)]
    if (!target) return
    setAnnouncement(props.onReorder(id, target.id, direction === 'left' ? 'before' : 'after'))
    if (restoreFocus) {
      queueMicrotask(() => {
        if (control.isConnected) control.focus()
      })
    }
  }
  /** Under "Show enabled only" a disabled app's tile leaves: say so, and hand its focus on. */
  const setEnabled = (id: WorkspaceAppId, enabled: boolean, control: HTMLButtonElement) => {
    const hadFocus = document.activeElement === control
    const index = tiles().findIndex((app) => app.id === id)
    const name = tiles()[index]?.name
    props.onSetEnabled(id, enabled)
    if (enabled || !enabledOnly()) return
    setAnnouncement(`${name} removed from your sidebar.`)
    if (!hadFocus) return
    queueMicrotask(() => {
      if (control.isConnected) return
      const left = grid?.isConnected ? [...grid.children] : []
      const next = left[Math.min(index, left.length - 1)]?.querySelector<HTMLElement>('button')
      ;(next ?? enabledOnlyButton)?.focus()
    })
  }
  const dragOver = (event: DragEvent, id: WorkspaceAppId) => {
    const dragged = draggingId()
    if (!dragged || dragged === id) return
    event.preventDefault()
    if (event.dataTransfer) event.dataTransfer.dropEffect = 'move'
    setDropTargetId(id)
    setDropPosition(positionFor(event, event.currentTarget as HTMLElement))
  }
  const drop = (event: DragEvent, targetId: WorkspaceAppId) => {
    const dragged = draggingId()
    if (!dragged || dragged === targetId) return
    event.preventDefault()
    setAnnouncement(
      props.onReorder(dragged, targetId, positionFor(event, event.currentTarget as HTMLElement))
    )
    clearDrag()
  }
  const clearDrag = () => {
    setDraggingId(undefined)
    setDropTargetId(undefined)
    setDropPosition(undefined)
  }

  return (
    <main class="workspace-app-library" aria-labelledby="workspace-app-library-title">
      <header class="workspace-app-library__header">
        <div class="workspace-app-library__heading">
          <Heading as="h1" size="display" id="workspace-app-library-title">
            App Library
          </Heading>
          <p>Choose the views and tools in your workspace.</p>
        </div>
        <div class="workspace-app-library__controls">
          <InputGroup class="w-64 max-w-full flex-1 basis-48">
            <InputGroupAddon>
              <Search aria-hidden="true" />
            </InputGroupAddon>
            <InputGroupInput
              ref={(element) => (searchInput = element)}
              aria-label="Search apps"
              type="search"
              placeholder="Search apps"
              value={search()}
              onInput={(event) => setSearch(event.currentTarget.value)}
            />
          </InputGroup>
          <Show when={updateCount() > 0 && packageControls()}>
            {(controls) => (
              <ActionButton
                variant="secondary"
                size="sm"
                busy={controls().busy() === 'update-all'}
                busyLabel="Updating installed apps"
                disabled={controls().busy() !== undefined}
                tooltip={`Update all ${updateCount()} installed ${updateCount() === 1 ? 'app' : 'apps'} with available updates`}
                onClick={() => controls().updateAll()}
              >
                <Download aria-hidden="true" />
                Update all ({updateCount()})
              </ActionButton>
            )}
          </Show>
          <ActionButton
            ref={(element: HTMLButtonElement) => (enabledOnlyButton = element)}
            variant={enabledOnly() ? 'secondary' : 'outline'}
            size="sm"
            aria-pressed={enabledOnly() ? 'true' : 'false'}
            tooltip={enabledOnly() ? 'Show every available app' : 'Show only apps in your sidebar'}
            onClick={() => setEnabledOnly(!enabledOnly())}
          >
            Show enabled only
          </ActionButton>
          <ActionButton
            variant="outline"
            size="sm"
            tooltip="Restore the default apps and sidebar order"
            onClick={() => {
              props.onReset()
              setAnnouncement('Default apps and order restored.')
            }}
          >
            Reset Navigation
          </ActionButton>
        </div>
      </header>
      <div class="workspace-app-library__body">
        <Show
          when={tiles().length > 0 || foundBelow()}
          fallback={
            <p class="workspace-app-library__empty" role="status">
              No apps match these filters.
            </p>
          }
        >
          <div ref={(element) => (grid = element)} class="workspace-app-library__grid">
            <For each={tiles()}>
              {(app, index) => (
                <AppLibraryTile
                  app={app}
                  enabled={enabledIds().has(app.id)}
                  canMoveLeft={index() > 0}
                  canMoveRight={index() < tiles().length - 1}
                  reorderable={tiles().length > 1}
                  dropTargetId={dropTargetId()}
                  dropPosition={dropPosition()}
                  onDragOver={(event) => dragOver(event, app.id)}
                  onDrop={(event) => drop(event, app.id)}
                  onDragStart={setDraggingId}
                  onDragEnd={clearDrag}
                  onMove={(direction, control) => move(app.id, direction, control)}
                  onOpen={props.onOpen}
                  onSetEnabled={setEnabled}
                  installed={(() => {
                    const installed = installedPackage(app)
                    const controls = packageControls()
                    return installed && controls
                      ? { app: installed, sources: packages()?.sources ?? [], controls }
                      : undefined
                  })()}
                />
              )}
            </For>
          </div>
        </Show>
        {/* Rendered under "Show enabled only" too: it owns the installed tiles' dialogs. */}
        <Show when={props.appPackages}>
          {(service) => (
            <Loading fallback={null}>
              <AppPackagesSection
                service={service()}
                search={search()}
                listed={!enabledOnly()}
                isLoaded={(id) => workspaceAppIds().has(id)}
                onState={setPackages}
                controls={setPackageControls}
                onInstalled={(id) => props.onAppInstalled?.(id)}
                onUpdated={(id) => props.onAppUpdated?.(id)}
                onUninstalled={(id) => props.onAppUninstalled?.(id)}
              />
            </Loading>
          )}
        </Show>
        <Show when={!enabledOnly() && matchesFolded(CORTANA_ADD_ON_FOLDED) && props.cortanaAddOn}>
          {(service) => (
            <section
              class="flex flex-col gap-3 pt-8"
              aria-labelledby="workspace-app-library-add-ons"
            >
              <Heading as="h2" size="section" id="workspace-app-library-add-ons">
                Add-ons
              </Heading>
              <Loading fallback={null}>
                <CortanaAddOnCard service={service()} />
              </Loading>
            </section>
          )}
        </Show>
      </div>
      <footer class="workspace-app-library__footer">
        <p>Drag to reorder.</p>
        <p class="workspace-app-library__footer-note">Skills for your agents live in Plugins.</p>
      </footer>
      <p class="visually-hidden" role="status" aria-live="polite">
        {announcement()}
      </p>
    </main>
  )
}
