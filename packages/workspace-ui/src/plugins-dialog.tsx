import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from '@adea-ai/ui/components/ui/alert-dialog'
import { LoadingBar } from '@adea-ai/ui/components/ui/progress'
import { Badge } from '@adea-ai/ui/components/ui/badge'
import { Spinner } from '@adea-ai/ui/components/ui/spinner'
import { Button } from '@adea-ai/ui/components/ui/button'
import { ActionButton } from '@adea-ai/ui/components/composites/action-button'
import {
  CatalogBrowser,
  CatalogDetail,
  CatalogDetailSection,
  type CatalogBrowserEntry,
  type CatalogBrowserGroup,
  type CatalogBrowserTab,
} from '@adea-ai/ui/components/composites/catalog-browser'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@adea-ai/ui/components/ui/dropdown-menu'
import {
  Empty,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from '@adea-ai/ui/components/ui/empty'
import { Checkbox } from '@adea-ai/ui/components/ui/checkbox'
import { ItemGroup, ItemGroupEntry, ItemTitle } from '@adea-ai/ui/components/ui/item'
import { ToggleGroup, ToggleGroupItem } from '@adea-ai/ui/components/ui/toggle-group'
import { Text } from '@adea-ai/ui/components/ui/typography'
import { Blocks, Check, ChevronDown, ChevronUp, Filter, ShieldCheck } from '@lucide/solid'
import { createEffect, createMemo, createSignal, flush, For, Loading, Show } from 'solid-js'
import { lazy } from '@adea-ai/app-ui/lib/lazy-surface'

import { ModalDialog } from '@adea-ai/ui/components/ui/modal-dialog'
import { PluginLogo } from './plugin-logo'
import { createNoticeToast, notifyInfo } from '@adea-ai/app-ui/lib/notify'

// Skills load when Skills is chosen, never with the plugin catalog.
const SkillsPane = lazy(() => import('./skills-pane'))
type SkillsClientLoader = import('./skills-pane').SkillsClientLoader
type SkillsPathSources = import('./skills-pane').SkillsPathSources
type SkillScope = import('@adea-ai/types/dev-runtime').SkillScope
import type { WorkspaceAppActivation, WorkspacePlugin, WorkspacePluginsProvider } from './platform'
import { workspaceAppActivation } from './platform'
import type { RailItem, RailPreferencesV1 } from './rail-preferences'
import {
  defaultPluginFilter,
  filterWorkspacePlugins,
  getPopularWorkspacePlugins,
  groupWorkspacePlugins,
  isListedPlugin,
  type WorkspacePluginFilter,
} from './plugins'

/** The two catalogs the dialog switches between, each with its own Discover and Installed. */
type PluginsCategory = 'plugins' | 'skills'
type PluginTab = 'marketplace' | 'navigation' | 'yours' | 'skills-discover' | 'skills-installed'

const DEFAULT_TAB: Readonly<Record<PluginsCategory, PluginTab>> = {
  plugins: 'marketplace',
  skills: 'skills-discover',
}

const categoryOf = (tab: PluginTab): PluginsCategory =>
  tab === 'skills-discover' || tab === 'skills-installed' ? 'skills' : 'plugins'

/** The workspace whose catalog last had nothing to list, so reopening goes straight to Skills. */
let emptyCatalogIdentity: string | undefined

function CategorySwitch(props: {
  value: PluginsCategory
  onChange: (category: PluginsCategory) => void
}) {
  return (
    <ToggleGroup
      attached
      size="sm"
      variant="outline"
      aria-label="Catalog"
      value={props.value}
      onChange={(value: string | null) => {
        if (value === 'plugins' || value === 'skills') props.onChange(value)
      }}
    >
      <ToggleGroupItem value="plugins">Plugins</ToggleGroupItem>
      <ToggleGroupItem value="skills">Skills</ToggleGroupItem>
    </ToggleGroup>
  )
}

/**
 * One catalog record per plugin object. The browser's rows are keyed by entry
 * identity, so rebuilding these on every search or filter replaced every row
 * (and its logo) even when the plugin was unchanged. Plugin records are
 * immutable, so the projection is cached by identity, as the search haystack is.
 */
const catalogEntries = new WeakMap<WorkspacePlugin, CatalogBrowserEntry<WorkspacePlugin>>()

function toCatalogEntry(plugin: WorkspacePlugin): CatalogBrowserEntry<WorkspacePlugin> {
  const cached = catalogEntries.get(plugin)
  if (cached) return cached
  const entry: CatalogBrowserEntry<WorkspacePlugin> = {
    id: plugin.id,
    value: plugin,
    name: plugin.name,
    description: plugin.description,
    category: plugin.category,
    publisher: plugin.publisher,
    installed: plugin.installed,
  }
  catalogEntries.set(plugin, entry)
  return entry
}

/**
 * Rail customization handed to the App Library by the shell. The dialog owns
 * the controls; the rail owns the truth.
 */
export type AppLibraryNavigation = Readonly<{
  items: readonly RailItem[]
  activeItemId?: string
  preferences: RailPreferencesV1
  onReorder: (id: string, direction: 'up' | 'down') => void
  onSetHidden: (id: string, hidden: boolean) => void
  onReset: () => void
}>

const typeOptions = [
  ['all', 'All types'],
  ['apps', 'Apps'],
  ['connectors', 'Connectors'],
  ['skills', 'Skills'],
] as const

const ownershipOptions = [
  ['all', 'All'],
  ['team', 'Team'],
  ['public', 'Public'],
] as const

function PluginFilterMenu(props: {
  filter: WorkspacePluginFilter
  onChange: (filter: WorkspacePluginFilter) => void
  onOpenChange: (open: boolean) => void
}) {
  const active = () => props.filter.type !== 'all' || props.filter.ownership !== 'all'
  return (
    <DropdownMenu onOpenChange={props.onOpenChange} placement="bottom-start" gutter={4}>
      <DropdownMenuTrigger
        as={Button}
        variant="outline"
        size="sm"
        aria-pressed={active() ? 'true' : 'false'}
      >
        <Filter data-icon="inline-start" aria-hidden="true" />
        Filter
        <Show when={active()}>
          <span class="plugins-filter__dot" aria-hidden="true" />
        </Show>
      </DropdownMenuTrigger>
      <DropdownMenuContent
        hideArrow
        class="w-48 max-h-(--available-height) overflow-x-hidden overflow-y-auto"
      >
        <DropdownMenuGroup>
          <DropdownMenuLabel>Type</DropdownMenuLabel>
          <DropdownMenuRadioGroup
            value={props.filter.type}
            onChange={(type: unknown) => {
              if (type !== 'all' && type !== 'apps' && type !== 'connectors' && type !== 'skills')
                return
              props.onChange({ ...props.filter, type })
            }}
          >
            <For each={typeOptions}>
              {([value, label]) => (
                <DropdownMenuRadioItem value={value}>{label}</DropdownMenuRadioItem>
              )}
            </For>
          </DropdownMenuRadioGroup>
        </DropdownMenuGroup>
        <DropdownMenuSeparator />
        <DropdownMenuGroup>
          <DropdownMenuLabel>Ownership</DropdownMenuLabel>
          <DropdownMenuRadioGroup
            value={props.filter.ownership}
            onChange={(ownership: unknown) => {
              if (ownership !== 'all' && ownership !== 'team' && ownership !== 'public') return
              props.onChange({ ...props.filter, ownership })
            }}
          >
            <For each={ownershipOptions}>
              {([value, label]) => (
                <DropdownMenuRadioItem value={value}>{label}</DropdownMenuRadioItem>
              )}
            </For>
          </DropdownMenuRadioGroup>
        </DropdownMenuGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

/** The install refusal, in the user's terms, without leaking provider detail. */
function describeInstallFailure(error: unknown): string {
  const code = (error as { error?: { code?: string } } | null)?.error?.code
  if (code === 'verification-failure') return 'Couldn’t verify the catalog. Not installed.'
  if (code === 'stale_catalog' || code === 'stale_version')
    return 'Catalog changed. Reopen Plugins.'
  return 'The install could not be started.'
}

/** The uninstall refusal, in the user's terms, without leaking provider detail. */
function describeUninstallFailure(error: unknown): string {
  const state = (error as { state?: string } | null)?.state
  if (state === 'verification-failure') return 'Unexpected result. It may still be installed.'
  return 'The uninstall could not be completed.'
}

function UninstallPlugin(props: { name: string; saving: boolean; onConfirm: () => void }) {
  return (
    <AlertDialog>
      <AlertDialogTrigger
        as={Button}
        type="button"
        variant="outline"
        size="sm"
        aria-label={`Uninstall ${props.name}`}
        disabled={props.saving}
      >
        Uninstall
      </AlertDialogTrigger>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>Uninstall {props.name}?</AlertDialogTitle>
          <AlertDialogDescription>
            Removes it for everyone in this workspace.
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel as={Button} type="button" variant="outline">
            Keep plugin
          </AlertDialogCancel>
          <AlertDialogAction
            as={Button}
            type="button"
            variant="destructive"
            onClick={() => props.onConfirm()}
          >
            Uninstall
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  )
}

function activationEntryId(activation: WorkspaceAppActivation): string {
  return activation.status === 'activatable' ? activation.entryId : ''
}

/** Human-readable explanation for every fail-closed activation rejection. */
const ACTIVATION_REJECTION_COPY: Record<
  Exclude<
    Extract<WorkspaceAppActivation, { status: 'activation-unavailable' }>['reason'],
    'not-installed' | 'catalog-only'
  >,
  string
> = {
  'untrusted-entry': 'Can’t activate: not a trusted built-in entry.',
  'integrity-failure': 'Can’t activate: catalog mismatch. Refresh.',
  'plan-unverified': 'Can’t activate: no verified install plan.',
  stale: 'Can’t activate: catalog may be stale. Refresh.',
}

function activationUnavailableReason(activation: WorkspaceAppActivation): string {
  if (activation.status === 'activatable') return 'catalog-only'
  if (activation.reason === 'not-installed' || activation.reason === 'catalog-only')
    return activation.reason
  return ACTIVATION_REJECTION_COPY[activation.reason]
}

function AppActivationSection(props: { activation: WorkspaceAppActivation }) {
  const copy = () => activationUnavailableReason(props.activation)
  const isPlainReason = () =>
    props.activation.status === 'activatable' ||
    props.activation.reason === 'not-installed' ||
    props.activation.reason === 'catalog-only'
  return (
    <CatalogDetailSection title="Activation">
      <Show
        when={props.activation.status === 'activatable'}
        fallback={
          <p role="note">
            {/* Size + inline at the call site: lucide's unclassed default is a
               24px block, which stacks the mark on its own line above the
               copy (owner audit tkvr-3). */}
            <ShieldCheck aria-hidden="true" class="mr-0.5 inline size-4 align-middle" />
            <Show when={isPlainReason()} fallback={<span>{copy()}</span>}>
              {copy() === 'not-installed'
                ? 'Activation unlocks after this app is installed.'
                : 'Can’t activate: metadata and connectors only.'}
            </Show>
          </p>
        }
      >
        <p>
          <Check aria-hidden="true" class="mr-0.5 inline size-4 align-middle" /> Bundled first-party
          app entry <code>{activationEntryId(props.activation)}</code> can activate.
        </p>
      </Show>
    </CatalogDetailSection>
  )
}

function PluginDetail(props: {
  actionRef: (element: HTMLButtonElement) => void
  onUpdate: () => void
  onUninstall?: () => void
  plugin: WorkspacePlugin
  saving: boolean
}) {
  const activation = () => workspaceAppActivation(props.plugin)
  const unavailable = () => props.saving || props.plugin.installationStatus !== 'available'
  const installationNotice = () => {
    switch (props.plugin.installationStatus) {
      case 'pending-authorization':
        return 'Waiting for workspace approval.'
      case 'rejected-by-policy':
        return 'Workspace policy rejected this installation.'
      case 'superseded':
        return 'Superseded. Reopen Plugins.'
      case 'unavailable':
        return 'This catalog entry is currently unavailable.'
      default:
        return undefined
    }
  }
  return (
    <CatalogDetail
      sectionsLayout="columns"
      title={props.plugin.name}
      description={props.plugin.description}
      category={props.plugin.category}
      publisher={props.plugin.publisher}
      publishedByLabel={(publisher) => `Published by ${publisher}`}
      leading={
        <PluginLogo
          iconUrl={props.plugin.iconUrl}
          name={props.plugin.name}
          productKey={props.plugin.iconProductKey}
        />
      }
      eyebrow={props.plugin.kind === 'connector' ? 'Connector' : 'Skill'}
      badges={<Badge variant="outline">{props.plugin.sourceId ?? props.plugin.source}</Badge>}
      action={
        <Button
          ref={props.actionRef}
          type="button"
          variant={props.plugin.installed ? 'outline' : 'default'}
          // Not `disabled`: Add keeps the keyboard focus it was pressed with while it installs.
          aria-disabled={unavailable() ? 'true' : undefined}
          onClick={() => {
            if (!unavailable()) props.onUpdate()
          }}
        >
          <Show when={props.saving}>
            <Spinner size="inline" label={false} />
          </Show>
          {props.plugin.installationStatus === 'installed'
            ? 'Installed'
            : props.plugin.installationStatus === 'pending-authorization'
              ? 'Authorization pending'
              : props.plugin.installationStatus === 'rejected-by-policy'
                ? 'Rejected by policy'
                : props.plugin.installationStatus === 'superseded'
                  ? 'Superseded'
                  : props.plugin.installationStatus === 'unavailable'
                    ? 'Unavailable'
                    : 'Add'}
        </Button>
      }
      status={
        <div class="grid min-w-0 gap-2">
          <p role="status" class={props.plugin.installed ? undefined : 'sr-only'}>
            <Show when={props.plugin.installed}>
              <Check aria-hidden="true" class="mr-0.5 inline size-4 align-middle" /> Installed
              through Control Plane
            </Show>
          </p>
          <Show when={props.plugin.installationId ? props.onUninstall : undefined}>
            {(onUninstall) => (
              <div>
                <UninstallPlugin
                  name={props.plugin.name}
                  saving={props.saving}
                  onConfirm={() => onUninstall()()}
                />
              </div>
            )}
          </Show>
          <p role="status" class={installationNotice() ? undefined : 'sr-only'}>
            {installationNotice()}
          </p>
        </div>
      }
    >
      <CatalogDetailSection title="Capabilities">
        <ul class="grid gap-2 text-sm">
          <For each={props.plugin.capabilities}>
            {(capability) => (
              <li>
                <Check aria-hidden="true" class="mr-0.5 inline size-4 align-middle" /> {capability}
              </li>
            )}
          </For>
        </ul>
      </CatalogDetailSection>
      <CatalogDetailSection title="Connection">
        <p>
          <ShieldCheck aria-hidden="true" class="mr-0.5 inline size-4 align-middle" />
          {props.plugin.auth === 'oauth'
            ? 'OAuth provider'
            : props.plugin.auth === 'api-key'
              ? 'API credential provider'
              : 'Managed by this workspace'}
        </p>
        <p class="text-muted-foreground text-sm">Enables this provider for your agents.</p>
      </CatalogDetailSection>
      <CatalogDetailSection title="Bundle">
        <p>{props.plugin.surfaces.map((surface) => surface.toLocaleUpperCase()).join(' · ')}</p>
        <p class="text-muted-foreground text-sm">
          {props.plugin.sourceUrl
            ? `Source: ${props.plugin.sourceUrl}.`
            : `Source: ${props.plugin.sourceId ?? props.plugin.source}.`}
          {props.plugin.sourceRevision ? ` Commit: ${props.plugin.sourceRevision}.` : ''}
          {props.plugin.license ? ` License: ${props.plugin.license}.` : ''}
          {props.plugin.contentResolution === 'metadata-only' ? ' Content is metadata-only.' : ''}
        </p>
      </CatalogDetailSection>
      <Show when={props.plugin.appSurface}>
        {(app) => (
          <CatalogDetailSection title="App">
            <p class="text-muted-foreground text-sm">
              Platforms: {app().supportedPlatforms.join(', ') || 'unspecified'}.
              {app().requestedPermissions.length > 0
                ? ` Requests: ${app().requestedPermissions.join(', ')}.`
                : ' Requests no additional permissions.'}
              {app().version ? ` Version ${app().version}.` : ''}
              {app().digest ? ` Digest ${app().digest}.` : ''}
            </p>
          </CatalogDetailSection>
        )}
      </Show>
      <Show when={props.plugin.appSurface}>
        <AppActivationSection activation={activation()} />
      </Show>
    </CatalogDetail>
  )
}

function NavigationMissing() {
  return (
    <Empty class="min-h-0 min-w-0 flex-1">
      <EmptyHeader>
        <EmptyMedia variant="icon">
          <Blocks aria-hidden="true" />
        </EmptyMedia>
        <EmptyTitle role="heading" aria-level={2}>
          Navigation is unavailable
        </EmptyTitle>
        <EmptyDescription>
          Open the App Library from the rail to manage navigation.
        </EmptyDescription>
      </EmptyHeader>
    </Empty>
  )
}

function NavigationPanel(props: { navigation: AppLibraryNavigation }) {
  return (
    <div class="flex min-h-0 flex-1 flex-col gap-3 overflow-auto px-5 pt-3.5 pb-5">
      <Text variant="caption" tone="muted">
        Order and show rail items.
      </Text>
      <ItemGroup listLabel="Rail items">
        <For each={props.navigation.items}>
          {(item) => (
            <ItemGroupEntry
              variant="outline"
              size="sm"
              trailing={
                <span class="flex items-center gap-1">
                  <ActionButton
                    type="button"
                    variant="ghost"
                    size="icon-sm"
                    tooltip={`Move ${item.label} up`}
                    aria-label={`Move ${item.label} up`}
                    onClick={() => props.navigation.onReorder(item.id, 'up')}
                  >
                    <ChevronUp aria-hidden="true" />
                  </ActionButton>
                  <ActionButton
                    type="button"
                    variant="ghost"
                    size="icon-sm"
                    tooltip={`Move ${item.label} down`}
                    aria-label={`Move ${item.label} down`}
                    onClick={() => props.navigation.onReorder(item.id, 'down')}
                  >
                    <ChevronDown aria-hidden="true" />
                  </ActionButton>
                  <Checkbox
                    class="ms-2"
                    label="Show"
                    checked={!props.navigation.preferences.hidden.includes(item.id)}
                    onChange={(checked: boolean) => props.navigation.onSetHidden(item.id, !checked)}
                  />
                </span>
              }
            >
              <span class="flex min-w-0 flex-wrap items-center gap-x-2">
                <ItemTitle>{item.label}</ItemTitle>
                <Show when={props.navigation.activeItemId === item.id}>
                  <Badge variant="secondary">Active</Badge>
                </Show>
              </span>
            </ItemGroupEntry>
          )}
        </For>
      </ItemGroup>
      <Button type="button" variant="outline" size="sm" onClick={() => props.navigation.onReset()}>
        Reset Navigation
      </Button>
    </div>
  )
}

export function PluginsDialog(props: {
  onClose: () => void
  open: boolean
  provider?: WorkspacePluginsProvider
  navigation?: AppLibraryNavigation
  /** Set while nobody is signed in: browsing is open, but adding a plugin offers this. */
  onSignIn?: () => void
  /** Skills on this computer; without a client the tab says ADEA must be open on it. */
  skills?: {
    client?: SkillsClientLoader
    projectRoot?: string
    /** Folder typeahead and the native picker for the Skills path fields. */
    paths?: SkillsPathSources
  }
}) {
  const [plugins, setPlugins] = createSignal<readonly WorkspacePlugin[]>([])
  const [loadedIdentity, setLoadedIdentity] = createSignal<string>()
  const cacheIdentity = createMemo(() => props.provider?.cacheIdentity?.() ?? 'unscoped')
  // Hide the previous scope synchronously in the same reactive turn as the
  // provider's principal changes; the effect below then loads the new list.
  const displayedPlugins = createMemo(() => (loadedIdentity() === cacheIdentity() ? plugins() : []))
  const [filterOpen, setFilterOpen] = createSignal(false)
  const [query, setQuery] = createSignal('')
  const [selectedId, setSelectedId] = createSignal<string | null>(null)
  const [status, setStatus] = createSignal<'idle' | 'loading' | 'saving'>('idle')
  // Whether the CATALOG itself failed to load — the one case that replaces the
  // list. An install refusal keeps the list and reports separately.
  const [catalogFailed, setCatalogFailed] = createSignal(false)
  /** Counts the person's Try again on a catalog that did not load; each one reads it again. */
  const [catalogAttempt, setCatalogAttempt] = createSignal(0)
  const [installFailure, setInstallFailure] = createSignal<
    { pluginId: string; message: string } | undefined
  >()
  // An install or uninstall refusal is a toast: the list and the detail keep their layout.
  createNoticeToast(() => (props.open ? installFailure()?.message : undefined), {
    key: 'plugins-install-error',
  })
  const [catalogState, setCatalogState] = createSignal<
    'idle' | 'loading' | 'ready' | 'stale' | 'verification-failure' | 'unavailable'
  >('idle')
  // With nothing to add and nothing installed, there is no Plugins catalog to switch to: Skills is
  // all there is. A failed or unfinished load says nothing, so it keeps the catalog in view.
  const pluginsHidden = createMemo(() => {
    if (props.navigation) return false
    const identity = cacheIdentity()
    return loadedIdentity() === identity
      ? !plugins().some(isListedPlugin)
      : emptyCatalogIdentity === identity
  })
  const [chosenTab, setTab] = createSignal<PluginTab>('marketplace')
  // A memo, so a catalog that turns out empty does not draw Skills again under someone typing there.
  const tab = createMemo((): PluginTab =>
    pluginsHidden() && categoryOf(chosenTab()) === 'plugins' ? DEFAULT_TAB.skills : chosenTab()
  )
  const category = () => categoryOf(tab())
  // Each catalog reopens on the tab it was left on.
  const lastTab: Record<PluginsCategory, PluginTab> = { ...DEFAULT_TAB }
  const switchCategory = (next: PluginsCategory) => {
    if (next === category()) return
    lastTab[category()] = tab()
    setTab(lastTab[next])
  }
  // Kept here, not in the Skills view, so Discover and Installed share one scope.
  const [skillScope, setSkillScope] = createSignal<SkillScope>('global')
  const [skillProjectRoot, setSkillProjectRoot] = createSignal(props.skills?.projectRoot ?? '')
  const [filters, setFilters] = createSignal<
    Record<'marketplace' | 'yours', WorkspacePluginFilter>
  >({
    marketplace: defaultPluginFilter,
    yours: defaultPluginFilter,
  })
  const activeFilter = () => filters()[browserTab()] ?? defaultPluginFilter
  // The Navigation tab shows no browser; the list is computed as Discover so
  // the memo stays total without leaking the navigation value into the filter.
  const browserTab = (): 'marketplace' | 'yours' => {
    const current = tab()
    return current === 'yours' ? 'yours' : 'marketplace'
  }
  const visible = createMemo(() =>
    filterWorkspacePlugins(displayedPlugins(), browserTab(), query(), activeFilter())
  )
  const entries = createMemo(() => displayedPlugins().map(toCatalogEntry))
  const groups = createMemo<readonly CatalogBrowserGroup<WorkspacePlugin>[]>(() => {
    const grouped = groupWorkspacePlugins(visible())
    const showPopular =
      tab() === 'marketplace' &&
      query().trim().length === 0 &&
      activeFilter().type === 'all' &&
      activeFilter().ownership === 'all'
    const ordered = showPopular
      ? [{ category: 'Popular', plugins: getPopularWorkspacePlugins(visible()) }, ...grouped]
      : grouped
    return ordered.map((group) => ({
      id: group.category,
      label: group.category,
      entries: group.plugins.map(toCatalogEntry),
    }))
  })
  const tabs = (): readonly CatalogBrowserTab[] =>
    category() === 'skills'
      ? [
          { id: 'skills-discover', label: 'Discover', kind: 'supplemental' as const },
          { id: 'skills-installed', label: 'Installed', kind: 'supplemental' as const },
        ]
      : pluginTabs()
  const pluginTabs = (): readonly CatalogBrowserTab[] => [
    { id: 'marketplace', label: 'Discover' },
    { id: 'yours', label: 'Installed' },
    ...(props.navigation
      ? [
          {
            id: 'navigation',
            label: `Navigation (${props.navigation.items.length})`,
            kind: 'supplemental' as const,
          },
        ]
      : []),
  ]
  const catalogStatus = () =>
    catalogFailed() ? 'error' : status() === 'loading' ? 'loading' : 'ready'
  const catalogError = () =>
    catalogState() === 'verification-failure'
      ? {
          title: 'Plugin catalog could not be verified',
          description: 'Catalog signature didn’t verify.',
          role: 'alert' as const,
        }
      : {
          title: 'Plugin catalog unavailable',
          description: 'Check your connection.',
          role: 'alert' as const,
        }
  const emptyState = () =>
    tab() === 'yours'
      ? {
          title: 'No plugins added yet',
          description: 'Add one from Discover.',
        }
      : {
          title: 'No matching plugins',
          description: query().trim()
            ? `No plugins match “${query().trim()}”.`
            : 'No plugins match the current filters.',
        }
  // The catalog's own condition, while the list it describes is shown.
  createNoticeToast(
    () =>
      props.open && !pluginsHidden() && catalogState() === 'stale' && status() === 'idle'
        ? 'Registry offline. Showing the last good catalog.'
        : undefined,
    { key: 'plugins-catalog-stale', tone: 'warning' }
  )
  createNoticeToast(
    () =>
      props.open &&
      !pluginsHidden() &&
      catalogState() === 'verification-failure' &&
      status() === 'idle'
        ? 'Latest catalog failed verification.'
        : undefined,
    { key: 'plugins-catalog-unverified', persistent: true }
  )

  let installRevision = 0
  createEffect(
    () => ({
      provider: props.provider,
      identity: cacheIdentity(),
      open: props.open,
      attempt: catalogAttempt(),
    }),
    ({ provider, identity, open }) => {
      installRevision += 1
      setInstallFailure(undefined)
      if (loadedIdentity() !== identity) {
        setLoadedIdentity(undefined)
        setPlugins([])
        setSelectedId(null)
      }
      if (!open) return
      setCatalogFailed(false)
      setStatus('loading')
      setCatalogState('loading')
      let active = true
      const current = () =>
        active && props.open && props.provider === provider && cacheIdentity() === identity
      void provider
        ?.list()
        .then((items) => {
          if (!current()) return
          emptyCatalogIdentity = items.some(isListedPlugin) ? undefined : identity
          setPlugins(items)
          setLoadedIdentity(identity)
          setStatus('idle')
          setCatalogState(provider.getState?.() ?? 'ready')
        })
        .catch(() => {
          if (!current()) return
          setCatalogState(provider?.getState?.() ?? 'unavailable')
          setCatalogFailed(true)
          setStatus('idle')
        })
      if (!provider) {
        setCatalogState('unavailable')
        setCatalogFailed(true)
        setStatus('idle')
      }
      return () => {
        active = false
      }
    }
  )

  const close = () => {
    installRevision += 1
    setInstallFailure(undefined)
    setFilterOpen(false)
    setSelectedId(null)
    props.onClose()
  }
  let detailAction: HTMLButtonElement | undefined
  /** A new catalog draws the open plugin again: focus that went with the old one goes to its action. */
  const keepDetailFocus = () => {
    flush()
    const active = document.activeElement
    if (!active || active === document.body || active.getAttribute('role') === 'dialog')
      detailAction?.focus()
  }
  const update = async (plugin: WorkspacePlugin) => {
    const provider = props.provider
    if (!props.open || !provider || status() === 'saving') return
    const signIn = props.onSignIn
    if (signIn) {
      notifyInfo('Adding a plugin needs an ADEA account.', {
        key: 'plugins-install-error',
        action: () => (
          <Button type="button" variant="outline" size="xs" onClick={() => signIn()}>
            Sign in
          </Button>
        ),
      })
      return
    }
    const identity = cacheIdentity()
    const revision = installRevision
    const current = () =>
      revision === installRevision &&
      props.open &&
      provider === props.provider &&
      identity === cacheIdentity()
    setInstallFailure(undefined)
    setStatus('saving')
    try {
      const items = await provider.requestInstall(plugin.id)
      if (!current()) return
      setPlugins(items)
      setStatus('idle')
      setCatalogState(provider.getState?.() ?? 'ready')
      keepDetailFocus()
    } catch (error) {
      if (!current()) return
      // An install rejection — a stale snapshot, a policy refusal, an unknown
      // release — is NOT a catalog failure. Setting `status` to 'error' routed
      // the whole browser into `PluginListState`, which destroyed a list that
      // had loaded fine and told the user the catalog was unavailable. Report
      // the install failure and keep the catalog on screen.
      setInstallFailure({ pluginId: plugin.id, message: describeInstallFailure(error) })
      setStatus('idle')
    }
  }
  const uninstall = async (plugin: WorkspacePlugin) => {
    const provider = props.provider
    if (!props.open || !provider?.requestUninstall || status() === 'saving') return
    const identity = cacheIdentity()
    const revision = installRevision
    const current = () =>
      revision === installRevision &&
      props.open &&
      provider === props.provider &&
      identity === cacheIdentity()
    setInstallFailure(undefined)
    setStatus('saving')
    try {
      const items = await provider.requestUninstall(plugin.id)
      if (!current()) return
      setPlugins(items)
      setStatus('idle')
      setCatalogState(provider.getState?.() ?? 'ready')
      keepDetailFocus()
    } catch (error) {
      if (!current()) return
      // Like an install refusal, a failed uninstall keeps the catalog on screen.
      setInstallFailure({ pluginId: plugin.id, message: describeUninstallFailure(error) })
      setStatus('idle')
    }
  }

  return (
    <ModalDialog
      modal={false}
      class="flex h-full max-h-176 w-full max-w-280 flex-col overflow-hidden"
      description="Apps, providers and skills for your agents."
      onClose={close}
      open={props.open}
      title="Plugins"
    >
      <CatalogBrowser
        class="flex min-h-0 flex-1 flex-col"
        open={props.open}
        tabs={tabs()}
        tab={tab()}
        tabsLabel={category() === 'skills' ? 'Skills view' : 'Plugins view'}
        tabsLeading={
          <Show when={!pluginsHidden()}>
            <CategorySwitch value={category()} onChange={switchCategory} />
          </Show>
        }
        onTabChange={(value) => setTab(value as PluginTab)}
        renderSupplementalView={(value) =>
          value === 'navigation' ? (
            <Show when={props.navigation} fallback={<NavigationMissing />}>
              {(navigation) => <NavigationPanel navigation={navigation()} />}
            </Show>
          ) : value === 'skills-discover' || value === 'skills-installed' ? (
            // The view's own scroller, as Navigation has: the dialog clips, so a long skill
            // list had no way to scroll.
            <div
              class="flex min-h-0 flex-1 flex-col gap-3 overflow-auto px-4 pt-3 pb-5"
              data-slot="plugins-skills-scroller"
            >
              <Loading fallback={<LoadingBar label="Loading skills" />}>
                <SkillsPane
                  {...(props.skills?.client ? { client: props.skills.client } : {})}
                  {...(props.skills?.paths ? { paths: props.skills.paths } : {})}
                  view={value === 'skills-installed' ? 'installed' : 'discover'}
                  scope={skillScope()}
                  onScopeChange={setSkillScope}
                  projectRoot={skillProjectRoot()}
                  onProjectRootChange={setSkillProjectRoot}
                />
              </Loading>
            </div>
          ) : undefined
        }
        query={query()}
        onQueryChange={setQuery}
        searchLabel="Search plugins"
        searchPlaceholder="Search plugins"
        resultsRegionLabel="Plugin results"
        filterControl={
          <PluginFilterMenu
            filter={activeFilter()}
            onChange={(filter) =>
              setFilters((current) => ({
                ...current,
                [browserTab()]: filter,
              }))
            }
            onOpenChange={setFilterOpen}
          />
        }
        resultCount={visible().length}
        resultLabel={(count) => `${count} ${count === 1 ? 'plugin' : 'plugins'}`}
        loadingLabel="Loading plugins"
        status={catalogStatus()}
        catalogError={catalogError()}
        catalogErrorAction={
          <Button type="button" size="sm" onClick={() => setCatalogAttempt((n) => n + 1)}>
            Try again
          </Button>
        }
        emptyState={emptyState()}
        groups={groups()}
        entries={entries()}
        selectedId={selectedId()}
        onSelect={(plugin) => setSelectedId(plugin.id)}
        onBack={() => setSelectedId(null)}
        backLabel="Back to plugins"
        detailRegionLabel="Plugin details"
        installedLabel="Installed"
        showMoreLabel={(hidden) => {
          const names = hidden.slice(0, 2).map((entry) => entry.name)
          return `See ${names.join(', ')}${hidden.length > 2 ? ' and more' : ''}`
        }}
        showLessLabel="Show less"
        interactionDisabled={filterOpen()}
        renderIcon={(plugin) => (
          <PluginLogo
            iconUrl={plugin.iconUrl}
            name={plugin.name}
            productKey={plugin.iconProductKey}
          />
        )}
        renderDetail={(plugin) => (
          <PluginDetail
            actionRef={(element) => (detailAction = element)}
            onUpdate={() => void update(plugin)}
            onUninstall={
              props.provider?.requestUninstall ? () => void uninstall(plugin) : undefined
            }
            plugin={plugin}
            saving={status() === 'saving'}
          />
        )}
      />
    </ModalDialog>
  )
}
