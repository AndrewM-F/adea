// Settings › Sync › Folders (adea#317): keep a project folder in step with the same project on a
// machine this computer controls directly, by Git (branch, commits and work in progress) or by
// Files (everything `.gitignore` allows). One row per pair: its folders, where it stands, its mode
// (Off ends it) and Sync now. Folders here that another machine keeps in step are listed too,
// with a switch that ends them here. Minimal text: a state word, never a count.
import { focusWhenDrawn, keepFocus } from '@adea-ai/app-ui/lib/focus-when-drawn'
import { ActionButton } from '@adea-ai/ui/components/composites/action-button'
import { SettingsRow, SettingsSection } from '@adea-ai/ui/components/composites/settings'
import { createNoticeToast } from '@adea-ai/app-ui/lib/notify'
import { Badge } from '@adea-ai/ui/components/ui/badge'
import { Button } from '@adea-ai/ui/components/ui/button'
import { Label } from '@adea-ai/ui/components/ui/label'
import { NativeSelect } from '@adea-ai/ui/components/ui/native-select'
import { Spinner } from '@adea-ai/ui/components/ui/spinner'
import { Switch } from '@adea-ai/ui/components/ui/switch'
import { ToggleGroup, ToggleGroupItem } from '@adea-ai/ui/components/ui/toggle-group'
import type { FolderSyncPair } from '@adea-ai/types/dev-runtime'
import { FolderSync, Plus, RefreshCw } from '@lucide/solid'
import { createSignal, createUniqueId, For, onCleanup, onSettled, Show, untrack } from 'solid-js'

import { visibleInterval } from '@adea-ai/state/visible-interval'

import type { DevRuntimeService } from '../platform'
import {
  createFolderSyncClient,
  folderName,
  folderSyncIssueText,
  folderSyncStateLabel,
  type FolderSyncChoice,
  type FolderSyncClient,
} from './folder-sync'

/** How often an open panel reads the pairs again. */
const REFRESH_MS = 5_000

type BadgeVariant = 'success' | 'warning' | 'destructive' | 'info' | 'secondary'

function stateVariant(pair: FolderSyncPair): BadgeVariant {
  switch (pair.state) {
    case 'synced':
      return 'success'
    case 'syncing':
      return 'info'
    case 'needs_you':
      return 'warning'
    case 'failed':
      return 'destructive'
    default:
      return 'secondary'
  }
}

const MODES = [
  { value: 'off', label: 'Off' },
  { value: 'git', label: 'Git' },
  { value: 'files', label: 'Files' },
] as const

/** The panel; without a runtime (the web app) it shows nothing. */
export function FolderSyncPanel(props: { runtime?: DevRuntimeService }) {
  return (
    <Show when={props.runtime}>
      {(runtime) => <FolderSyncControls client={createFolderSyncClient(untrack(runtime))} />}
    </Show>
  )
}

export function FolderSyncControls(props: { client: FolderSyncClient }) {
  const [pairs, setPairs] = createSignal<readonly FolderSyncPair[] | undefined>()
  const [busy, setBusy] = createSignal<string | undefined>()
  const [error, setError] = createSignal<string | undefined>()
  createNoticeToast(error, { key: 'folder-sync-error' })
  const [adding, setAdding] = createSignal(false)
  let disposed = false

  const refresh = async () => {
    try {
      const next = await props.client.list()
      if (!disposed) setPairs(next)
    } catch {
      // A runtime that cannot list pairs (the web app, an older shell) shows no Folders section.
    }
  }
  onSettled(() => {
    void refresh()
    return visibleInterval(refresh, REFRESH_MS)
  })
  onCleanup(() => {
    disposed = true
  })

  const act = async (key: string, run: () => Promise<unknown>) => {
    if (busy()) return
    const restoreFocus = keepFocus(() => addButton)
    setBusy(key)
    setError(undefined)
    try {
      await run()
    } catch (failure) {
      if (!disposed) setError((failure as Error)?.message || "Couldn't change folder sync.")
    } finally {
      if (!disposed) setBusy(undefined)
      await refresh()
      restoreFocus()
    }
  }

  let addButton: HTMLButtonElement | undefined
  const ours = () => (pairs() ?? []).filter((pair) => pair.role === 'this')
  const theirs = () => (pairs() ?? []).filter((pair) => pair.role === 'peer')

  return (
    <Show when={pairs() !== undefined}>
      <div class="flex flex-col gap-4">
        <SettingsSection title="Folders" data-slot="folder-sync">
          <For each={ours()} keyed={(pair) => pair.pairId}>
            {(pair) => (
              <SettingsRow
                label={folderName(pair().path)}
                description={`${pair().machineName} · ${folderName(pair().remotePath)}`}
                data-slot="folder-sync-pair"
                data-state={pair().state}
              >
                <div class="flex min-w-0 flex-col items-end gap-2">
                  <div class="flex flex-wrap items-center justify-end gap-2">
                    <Badge variant={stateVariant(pair())} data-slot="folder-sync-state">
                      <Show when={pair().state === 'syncing'}>
                        <Spinner size="inline" label={false} />
                      </Show>
                      {folderSyncStateLabel(pair().state)}
                    </Badge>
                    <ToggleGroup
                      variant="outline"
                      size="sm"
                      aria-label={`Sync ${folderName(pair().path)}`}
                      value={pair().mode}
                      disabled={busy() !== undefined}
                      onChange={(value: string | null) => {
                        if (value !== 'off' && value !== 'git' && value !== 'files') return
                        if (value === pair().mode) return
                        void act(pair().pairId, () => props.client.setMode(pair().pairId, value))
                      }}
                    >
                      <For each={MODES}>
                        {(mode) => (
                          <ToggleGroupItem value={mode.value}>{mode.label}</ToggleGroupItem>
                        )}
                      </For>
                    </ToggleGroup>
                    <ActionButton
                      type="button"
                      variant="ghost"
                      size="icon-xs"
                      aria-label={`Sync ${folderName(pair().path)} now`}
                      tooltip="Sync now"
                      disabled={busy() !== undefined}
                      onClick={() =>
                        void act(pair().pairId, () => props.client.syncNow(pair().pairId))
                      }
                    >
                      <RefreshCw aria-hidden="true" />
                    </ActionButton>
                  </div>
                  <Show when={pair().issues.length > 0}>
                    <ul
                      class="flex max-w-full flex-col items-end gap-0.5 text-xs wrap-anywhere text-muted-foreground"
                      data-slot="folder-sync-issues"
                    >
                      <For each={pair().issues.slice(0, 3)}>
                        {(issue) => <li>{folderSyncIssueText(issue, pair().machineName)}</li>}
                      </For>
                    </ul>
                  </Show>
                </div>
              </SettingsRow>
            )}
          </For>
          <For each={theirs()} keyed={(pair) => pair.pairId}>
            {(pair) => (
              <SettingsRow
                label={folderName(pair().path)}
                description={`From ${pair().machineName}`}
                data-slot="folder-sync-incoming"
              >
                <div class="flex items-center gap-2">
                  <Badge variant="secondary">{pair().mode === 'git' ? 'Git' : 'Files'}</Badge>
                  <Switch
                    checked
                    disabled={busy() !== undefined}
                    aria-label={`Sync ${folderName(pair().path)} from ${pair().machineName}`}
                    onChange={(checked: boolean) => {
                      if (!checked)
                        void act(pair().pairId, () => props.client.setMode(pair().pairId, 'off'))
                    }}
                    children={false}
                  />
                </div>
              </SettingsRow>
            )}
          </For>
          <Show
            when={adding()}
            fallback={
              <SettingsRow
                label="Sync a folder"
                help="Keep a project folder in step with another machine you control."
              >
                <Button
                  ref={(element) => (addButton = element)}
                  type="button"
                  variant="outline"
                  size="sm"
                  aria-label="Add a folder to sync"
                  onClick={() => setAdding(true)}
                >
                  <Plus aria-hidden="true" />
                  Add
                </Button>
              </SettingsRow>
            }
          >
            <AddFolderPair
              client={props.client}
              onCancel={() => {
                setAdding(false)
                focusWhenDrawn(() => addButton)
              }}
              onAdd={(input) =>
                act('add', async () => {
                  await props.client.add(input)
                  setAdding(false)
                })
              }
              busy={busy() === 'add'}
            />
          </Show>
        </SettingsSection>
      </div>
    </Show>
  )
}

function AddFolderPair(props: {
  client: FolderSyncClient
  busy: boolean
  onCancel(): void
  onAdd(input: {
    projectId: string
    machineId: string
    remoteProjectId: string
    mode: 'git' | 'files'
  }): void
}) {
  const ids = { project: createUniqueId(), machine: createUniqueId(), there: createUniqueId() }
  const [projects, setProjects] = createSignal<readonly FolderSyncChoice[]>([])
  const [machines, setMachines] = createSignal<readonly FolderSyncChoice[] | undefined>()
  const [remote, setRemote] = createSignal<readonly FolderSyncChoice[]>([])
  const [projectId, setProjectId] = createSignal('')
  const [machineId, setMachineId] = createSignal('')
  const [remoteProjectId, setRemoteProjectId] = createSignal('')
  const [mode, setMode] = createSignal<'git' | 'files'>('git')
  const [readError, setReadError] = createSignal<string | undefined>()
  createNoticeToast(readError, { key: 'folder-sync-error' })
  let disposed = false
  onCleanup(() => {
    disposed = true
  })
  let row: HTMLElement | undefined
  /** The button that opened the form is gone: its first control takes focus. */
  const focusFirst = () => focusWhenDrawn(() => row?.querySelector<HTMLElement>('select, button'))

  onSettled(() => {
    focusFirst()
    void props.client.projects().then(
      (items) => !disposed && (setProjects(items), setProjectId(items[0]?.id ?? '')),
      () => undefined
    )
    void props.client.machines().then(
      (items) => {
        if (disposed) return
        setMachines(items)
        focusFirst()
        if (items[0]) chooseMachine(items[0].id)
      },
      () => !disposed && setMachines([])
    )
  })

  const chooseMachine = (id: string) => {
    setMachineId(id)
    setReadError(undefined)
    setRemote([])
    setRemoteProjectId('')
    if (!id) return
    void props.client.remoteProjects(id).then(
      (items) => {
        if (disposed || machineId() !== id) return
        setRemote(items)
        setRemoteProjectId(items[0]?.id ?? '')
      },
      // Without a word the list looks like a machine with no projects.
      (failure) => {
        if (disposed || machineId() !== id) return
        setReadError((failure as Error)?.message || "Couldn't read that machine's projects.")
      }
    )
  }

  const ready = () => !!projectId() && !!machineId() && !!remoteProjectId() && !props.busy

  return (
    <SettingsRow
      ref={(element) => (row = element)}
      label="Sync a folder"
      orientation="vertical"
      data-slot="folder-sync-add"
    >
      <Show
        when={machines() === undefined || machines()!.length > 0}
        fallback={
          <div class="flex items-center justify-between gap-2 text-sm text-muted-foreground">
            <span>Pair a machine with full control first.</span>
            <Button type="button" variant="ghost" size="sm" onClick={() => props.onCancel()}>
              Cancel
            </Button>
          </div>
        }
      >
        <div class="@container">
          <div class="grid grid-cols-1 gap-3 @lg:grid-cols-3">
            <span class="flex min-w-0 flex-col gap-1">
              <Label for={ids.project}>Here</Label>
              <NativeSelect
                id={ids.project}
                size="sm"
                value={projectId()}
                onChange={(event) => setProjectId(event.currentTarget.value)}
                options={projects().map((item) => ({ value: item.id, label: item.label }))}
              />
            </span>
            <span class="flex min-w-0 flex-col gap-1">
              <Label for={ids.machine}>Machine</Label>
              <NativeSelect
                id={ids.machine}
                size="sm"
                value={machineId()}
                onChange={(event) => chooseMachine(event.currentTarget.value)}
                options={(machines() ?? []).map((item) => ({ value: item.id, label: item.label }))}
              />
            </span>
            <span class="flex min-w-0 flex-col gap-1">
              <Label for={ids.there}>There</Label>
              <NativeSelect
                id={ids.there}
                size="sm"
                value={remoteProjectId()}
                onChange={(event) => setRemoteProjectId(event.currentTarget.value)}
                options={remote().map((item) => ({ value: item.id, label: item.label }))}
              />
            </span>
          </div>
        </div>
        <div class="flex flex-wrap items-center justify-between gap-2 pt-4">
          <ToggleGroup
            variant="outline"
            size="sm"
            aria-label="What to sync"
            value={mode()}
            onChange={(value: string | null) => {
              if (value === 'git' || value === 'files') setMode(value)
            }}
          >
            <ToggleGroupItem value="git">Git</ToggleGroupItem>
            <ToggleGroupItem value="files">Files</ToggleGroupItem>
          </ToggleGroup>
          <div class="flex items-center gap-2">
            <Button type="button" variant="ghost" size="sm" onClick={() => props.onCancel()}>
              Cancel
            </Button>
            <Button
              type="button"
              size="sm"
              disabled={!ready()}
              onClick={() =>
                props.onAdd({
                  projectId: projectId(),
                  machineId: machineId(),
                  remoteProjectId: remoteProjectId(),
                  mode: mode(),
                })
              }
            >
              <Show when={props.busy} fallback={<FolderSync aria-hidden="true" />}>
                <Spinner size="inline" label={false} />
              </Show>
              Sync
            </Button>
          </div>
        </div>
      </Show>
    </SettingsRow>
  )
}
