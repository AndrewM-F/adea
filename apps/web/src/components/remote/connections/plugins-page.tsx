import { createSignal, For, Match, Show, Switch, untrack } from 'solid-js'
import { Search } from '@lucide/solid'
import { ChoiceGroup } from '@adea-ai/app-ui/components/choice-group'
import { LoadingSkeleton } from '@adea-ai/app-ui/components/loading-skeleton'
import { Badge } from '@adea-ai/ui/components/ui/badge'
import { Button } from '@adea-ai/ui/components/ui/button'
import { EmptyState } from '@adea-ai/ui/components/ui/empty'
import { InputGroup, InputGroupAddon, InputGroupInput } from '@adea-ai/ui/components/ui/input-group'
import {
  ItemDescription,
  ItemGroup,
  ItemGroupEntry,
  ItemTitle,
} from '@adea-ai/ui/components/ui/item'
import { ModalDialog } from '@adea-ai/ui/components/ui/modal-dialog'
import { StatusChip } from '@adea-ai/ui/components/ui/status-chip'
import { PluginLogo } from '@adea-ai/workspace-ui/plugin-logo'
import type { WorkspacePlugin, WorkspacePluginsProvider } from '@adea-ai/workspace-ui/platform'
import { createRegistryPluginsProvider, isListedPlugin } from '@adea-ai/workspace-ui/plugins'

import { createAsyncResource } from '@adea-ai/state/async-resource'
import { onReconnect } from '../../../lib/offline/refetch'
import { remoteClient } from '../../../lib/remote-client'
import { useRemoteUserId } from '../../../lib/remote-user'
import {
  isAdded,
  loadRemoteWorkspaces,
  PLUGIN_VIEWS,
  pluginsIn,
  pluginView,
  type PluginView,
} from '../../../lib/remote-connections'
import { RemoteSignedOutError } from '../../../lib/remote-machines'
import { useAction } from '../dev-session-status'
import { RemotePage } from '../shell/remote-page'
import { SignedOut } from '../signed-out'
import { WorkspaceChoice } from './workspace-choice'

/** Rows drawn at once: the catalog is long, and search finds the rest. */
const SHOWN = 60

const STATUS: Readonly<Partial<Record<WorkspacePlugin['installationStatus'], string>>> = {
  'pending-authorization': 'Waiting for approval',
  'rejected-by-policy': 'Not allowed',
  superseded: 'Out of date',
  unavailable: 'Unavailable',
}

/**
 * A workspace's plugins, and the services and MCP servers among them. Adding one goes through the
 * same catalog and approval as in ADEA; a key a plugin needs is never typed or kept here.
 */
export function PluginsPage(props: { view?: string | undefined }) {
  const [workspaces, { refetch }] = createAsyncResource(loadRemoteWorkspaces)
  onReconnect(refetch)
  const [chosen, setChosen] = createSignal<string>()
  const userId = useRemoteUserId()
  const workspaceId = () => chosen() ?? workspaces.latest?.[0]?.id
  return (
    <RemotePage title="Plugins" back="/connections">
      <Switch>
        <Match when={workspaces.error instanceof RemoteSignedOutError}>
          <SignedOut detail="Sign in again to see your plugins." />
        </Match>
        <Match when={workspaces.error && !workspaces.latest}>
          <CouldNotLoad onRetry={refetch} />
        </Match>
        <Match when={!workspaces.latest || userId.loading}>
          <LoadingSkeleton label="Loading plugins" count={6} />
        </Match>
        <Match when={workspaceId()} keyed>
          {(id) => (
            <>
              <WorkspaceChoice
                workspaces={workspaces.latest ?? []}
                value={id}
                onChange={setChosen}
              />
              <Catalog workspaceId={id} userId={userId()} view={pluginView(props.view)} />
            </>
          )}
        </Match>
      </Switch>
    </RemotePage>
  )
}

function CouldNotLoad(props: { onRetry: () => void }) {
  return (
    <EmptyState
      announceAs="alert"
      title="Could not load plugins"
      detail="Check your connection."
      actionLabel="Try again"
      action={() => props.onRetry()}
    />
  )
}

function Catalog(props: { workspaceId: string; userId: string | undefined; view: PluginView }) {
  const provider = untrack(() => {
    const { workspaceId, userId } = props
    return createRegistryPluginsProvider({
      client: remoteClient,
      getWorkspaceId: () => workspaceId,
      getUserId: () => userId,
    })
  })
  const [plugins, { refetch }] = createAsyncResource(() => provider.list())
  onReconnect(refetch)
  const [changed, setChanged] = createSignal<readonly WorkspacePlugin[]>()
  const [view, setView] = createSignal<PluginView>(untrack(() => props.view))
  const [query, setQuery] = createSignal('')
  const [openId, setOpenId] = createSignal<string>()
  const all = () => changed() ?? plugins.latest ?? []
  const found = () => pluginsIn(all(), view(), query())
  return (
    <Switch>
      <Match when={plugins.error && !plugins.latest}>
        <CouldNotLoad onRetry={refetch} />
      </Match>
      <Match when={!plugins.latest}>
        <LoadingSkeleton label="Loading plugins" count={6} />
      </Match>
      <Match when={!all().some(isListedPlugin)}>
        <EmptyState title="No plugins to add yet" detail="Add skills in ADEA on your computer." />
      </Match>
      <Match when={plugins.latest}>
        <div class="mb-3 flex flex-wrap items-center gap-2">
          <ChoiceGroup
            touchTarget="comfortable"
            aria-label="Plugins to show"
            value={view()}
            options={PLUGIN_VIEWS}
            onChange={setView}
          />
          <InputGroup class="min-w-40 flex-1">
            <InputGroupAddon>
              <Search aria-hidden="true" />
            </InputGroupAddon>
            <InputGroupInput
              type="search"
              aria-label="Search plugins"
              placeholder="Search plugins"
              value={query()}
              onInput={(event) => setQuery(event.currentTarget.value)}
            />
          </InputGroup>
        </div>
        <Show
          when={found().length > 0}
          fallback={
            <p role="status" class="text-muted-foreground py-6 text-center text-sm">
              {view() === 'added' && !query() ? 'Nothing added yet' : 'No plugins match'}
            </p>
          }
        >
          <ItemGroup listLabel="Plugins">
            <For each={found().slice(0, SHOWN)}>
              {(plugin) => (
                <ItemGroupEntry
                  variant="outline"
                  size="lg"
                  media={
                    <PluginLogo
                      name={plugin.name}
                      {...(plugin.iconUrl ? { iconUrl: plugin.iconUrl } : {})}
                      {...(plugin.iconProductKey ? { productKey: plugin.iconProductKey } : {})}
                    />
                  }
                  trailing={
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      touchTarget="comfortable"
                      aria-label={`${isAdded(plugin) ? 'Open' : 'View'} ${plugin.name}`}
                      onClick={() => setOpenId(plugin.id)}
                    >
                      {isAdded(plugin) ? 'Added' : 'View'}
                    </Button>
                  }
                >
                  <ItemTitle>{plugin.name}</ItemTitle>
                  <ItemDescription>{plugin.description}</ItemDescription>
                </ItemGroupEntry>
              )}
            </For>
          </ItemGroup>
          <Show when={found().length > SHOWN}>
            <p class="text-muted-foreground mt-3 text-xs">
              Showing {SHOWN} of {found().length}. Search to find the rest.
            </p>
          </Show>
        </Show>
        <Show when={all().find((plugin) => plugin.id === openId())}>
          {(plugin) => (
            <PluginDialog
              plugin={plugin()}
              provider={provider}
              onChanged={setChanged}
              onClose={() => setOpenId(undefined)}
            />
          )}
        </Show>
      </Match>
    </Switch>
  )
}

function PluginDialog(props: {
  plugin: WorkspacePlugin
  provider: WorkspacePluginsProvider
  onChanged: (plugins: readonly WorkspacePlugin[]) => void
  onClose: () => void
}) {
  const action = useAction('Could not change the plugin. Try again.', 'remote-plugin-change')
  const change = (request: Promise<readonly WorkspacePlugin[]>) =>
    action.run(async () => {
      props.onChanged(await request)
    })
  const status = () => STATUS[props.plugin.installationStatus]
  const removable = () =>
    isAdded(props.plugin) && props.plugin.installationId && props.provider.requestUninstall
  return (
    <ModalDialog
      open
      title={props.plugin.name}
      onClose={() => props.onClose()}
      footer={
        <div class="flex justify-end gap-2">
          <Show when={removable()}>
            <Button
              type="button"
              variant="outline"
              disabled={action.busy()}
              onClick={() => void change(props.provider.requestUninstall!(props.plugin.id))}
            >
              Remove
            </Button>
          </Show>
          <Show when={props.plugin.installationStatus === 'available'}>
            <Button
              type="button"
              disabled={action.busy()}
              onClick={() => void change(props.provider.requestInstall(props.plugin.id))}
            >
              Add
            </Button>
          </Show>
        </div>
      }
    >
      <div class="flex flex-col gap-4 text-sm">
        <div class="flex flex-wrap items-center gap-2">
          <Badge variant="outline">{props.plugin.publisher}</Badge>
          <Show when={props.plugin.surfaces.includes('mcp')}>
            <Badge variant="outline">MCP server</Badge>
          </Show>
          <Show when={status() ?? (props.plugin.installed ? 'Added' : undefined)}>
            {(label) => (
              <StatusChip tone={props.plugin.installed ? 'success' : 'warning'} label={label()} />
            )}
          </Show>
        </div>
        <p class="text-pretty">{props.plugin.description}</p>
        <Show when={props.plugin.capabilities.length > 0}>
          <Facts title="What it can do" items={props.plugin.capabilities} />
        </Show>
        <Show when={props.plugin.requiredCredentials?.length}>
          <Facts title="Needs" items={props.plugin.requiredCredentials ?? []} />
          <p class="text-muted-foreground text-xs">
            Enter these in ADEA on the machine your agents run on. They stay there.
          </p>
        </Show>
      </div>
    </ModalDialog>
  )
}

function Facts(props: { title: string; items: readonly string[] }) {
  return (
    <section class="flex flex-col gap-1.5">
      <h3 class="font-medium">{props.title}</h3>
      <ul class="text-muted-foreground flex list-disc flex-col gap-1 pl-5">
        <For each={props.items}>{(item) => <li class="wrap-anywhere">{item}</li>}</For>
      </ul>
    </section>
  )
}
