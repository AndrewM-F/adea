// Workspace settings › Providers (harnesses) and › Connections (git hosting) (ADR 0012). Lazy:
// loaded only when the section opens. Reads and writes go through the injected desktop service
// (the authenticated Dev Runtime command path); ids and labels only — no
// secret ever enters this view. Without the service (web-only) the pane
// renders the typed unavailable state instead of dead controls.
import { keepFocus, keepFocusWhile } from '@adea-ai/app-ui/lib/focus-when-drawn'
import { SettingsRow, SettingsSection } from '@adea-ai/ui/components/composites/settings'
import { Spinner } from '@adea-ai/ui/components/ui/spinner'
import { EmptyDescription } from '@adea-ai/ui/components/ui/empty'
import { NativeSelect } from '@adea-ai/ui/components/ui/native-select'
import { Button } from '@adea-ai/ui/components/ui/button'
import {
  HarnessInstallDialog,
  createHarnessInstallController,
  moreHarnesses,
  preferredHarnesses,
} from '@adea-ai/dev-view/harness-install'
import { For, Show, createMemo, createSignal, onSettled } from 'solid-js'

import { HarnessMark } from './harness-mark'

import { HarnessAccountsList } from './harness-accounts-list'
import { HarnessLaunchDefaults } from './harness-launch-defaults'
import { gitHostMark, ServiceRow } from './service-mark'

import {
  CONNECTIONS_UNAVAILABLE_TEXT,
  DEVICE_DEFAULT_VALUE,
  connectionsNotice,
  gitHostingRows,
  harnessAccountRows,
  isConnectionsUnavailable,
  type HarnessAccountRow,
} from './connections-model'
import type { WorkspaceConnectionsService, WorkspaceConnectionsSnapshot } from './platform'
import { LoadingSkeleton } from '@adea-ai/app-ui/components/loading-skeleton'
import { createNoticeToast } from '@adea-ai/app-ui/lib/notify'

type PaneState =
  | Readonly<{ kind: 'loading' }>
  | Readonly<{ kind: 'ready'; snapshot: WorkspaceConnectionsSnapshot }>
  | Readonly<{ kind: 'unavailable'; text: string }>

type Notice = Readonly<{ tone: 'status' | 'alert'; text: string }>

const EMPTY_INSTALLED: ReadonlySet<string> = new Set()

const installedIds = (snapshot: WorkspaceConnectionsSnapshot): ReadonlySet<string> => {
  const ids = new Set<string>()
  for (const harness of snapshot.connections.availableHarnesses) ids.add(harness.harnessId)
  return ids
}

/** An installed harness's first control, for focus whose own button left the page. */
const harnessControl = (harnessId: string) =>
  document.querySelector<HTMLElement>(`[data-harness-handle="${CSS.escape(harnessId)}"]`)

/**
 * `part` picks what this device's connections show: the harnesses (Settings › Machines ›
 * Harnesses) or the git hosts (Settings › Machines › Connections). Both by default.
 */
export function ConnectionsPane(props: {
  service?: WorkspaceConnectionsService
  part?: 'harnesses' | 'git'
}) {
  const showGit = () => props.part !== 'harnesses'
  const showHarnesses = () => props.part !== 'git'
  const [state, setState] = createSignal<PaneState>(
    props.service
      ? { kind: 'loading' }
      : { kind: 'unavailable', text: CONNECTIONS_UNAVAILABLE_TEXT }
  )
  const [notice, setNotice] = createSignal<Notice>()
  const [busy, markBusy] = createSignal(false)
  const setBusy = keepFocusWhile(markBusy)

  const readySnapshot = (): WorkspaceConnectionsSnapshot | undefined => {
    const current = state()
    return current.kind === 'ready' ? current.snapshot : undefined
  }
  const gitRows = createMemo(() => {
    const snapshot = readySnapshot()
    return snapshot && showGit() ? gitHostingRows(snapshot) : []
  })
  const accountRows = createMemo(() => {
    const snapshot = readySnapshot()
    return snapshot && showHarnesses() ? harnessAccountRows(snapshot) : []
  })
  const installed = createMemo(() => {
    const snapshot = readySnapshot()
    return snapshot ? installedIds(snapshot) : EMPTY_INSTALLED
  })

  const load = async (): Promise<WorkspaceConnectionsSnapshot | undefined> => {
    const service = props.service
    if (!service) return undefined
    try {
      const snapshot = await service.load()
      setState({ kind: 'ready', snapshot })
      return snapshot
    } catch (error) {
      setState({
        kind: 'unavailable',
        text: isConnectionsUnavailable(error)
          ? CONNECTIONS_UNAVAILABLE_TEXT
          : connectionsNotice('Loading connections', error),
      })
      return undefined
    }
  }
  // The newest versions come from the network, so they arrive after the list is already shown.
  const checkUpdates = async (): Promise<void> => {
    const service = props.service
    if (!service?.checkHarnessUpdates || !showHarnesses()) return
    try {
      const connections = await service.checkHarnessUpdates()
      setState((current) =>
        current.kind === 'ready'
          ? { kind: 'ready', snapshot: { ...current.snapshot, connections } }
          : current
      )
    } catch {
      // Offline or refused: the installed versions stay, with no update offered.
    }
  }

  const version = () => {
    const current = state()
    return current.kind === 'ready' ? current.snapshot.connections.version : 0
  }

  const mutate = async (action: string, run: () => Promise<unknown>, done: string) => {
    if (busy()) return
    setBusy(true)
    setNotice(undefined)
    try {
      await run()
      setNotice({ tone: 'status', text: done })
    } catch (error) {
      setNotice({ tone: 'alert', text: connectionsNotice(action, error) })
    } finally {
      // Always re-read the authoritative state; never keep a guessed outcome.
      await load()
      setBusy(false)
    }
  }

  const bindGitHosting = (host: string, value: string) =>
    void mutate(
      'Changing the git hosting connection',
      () =>
        props.service!.setGitHosting({
          host,
          credentialRefId: value === DEVICE_DEFAULT_VALUE ? null : value,
          expectedVersion: version(),
        }),
      value === DEVICE_DEFAULT_VALUE
        ? `${host} now uses the computer default.`
        : `${host} now uses the selected credential in this workspace.`
    )

  // Several harnesses update at once: only a row whose update is running waits. The host runs two
  // updates through the same package manager one after the other (installer-lanes.ts).
  const [updating, setUpdating] = createSignal<ReadonlySet<string>>(new Set())
  const updateHarness = (row: HarnessAccountRow) => {
    const update = props.service?.updateHarness
    if (!update || updating().has(row.harnessId)) return
    const restoreFocus = keepFocus(() => harnessControl(row.harnessId))
    setUpdating((current) => new Set(current).add(row.harnessId))
    setNotice(undefined)
    void update({ harnessId: row.harnessId })
      .then(
        // Another row's failure stays shown until the person acts again.
        () =>
          setNotice((current) =>
            current?.tone === 'alert'
              ? current
              : { tone: 'status', text: `${row.displayName} updated.` }
          ),
        (error: unknown) =>
          setNotice({
            tone: 'alert',
            text: connectionsNotice(`Updating ${row.displayName}`, error),
          })
      )
      // Always re-read the authoritative state; never keep a guessed outcome.
      .then(load)
      .finally(() => {
        setUpdating((current) => {
          const next = new Set(current)
          next.delete(row.harnessId)
          return next
        })
        restoreFocus()
      })
  }

  // Install from Settings: Claude Code, Codex, Antigravity and Pi, when missing, sit under the list
  // with Install; Discover more opens the picker with the rest.
  const [picking, setPicking] = createSignal(false)
  const installer = createHarnessInstallController(
    {
      install: (id) => props.service!.installHarness!.install(id),
      status: (id) => props.service!.installHarness!.status(id),
    },
    { onReady: () => void load() }
  )
  // An install started before this page was last closed still runs: its row follows it.
  const resumeInstalls = (snapshot: WorkspaceConnectionsSnapshot | undefined) => {
    if (!snapshot || !showHarnesses() || !props.service?.installHarness) return
    const installedHarnesses = installedIds(snapshot)
    for (const { id } of [...preferredHarnesses(), ...moreHarnesses()])
      if (!installedHarnesses.has(id)) void installer.resume(id)
  }
  onSettled(
    () =>
      void load().then((snapshot) => {
        resumeInstalls(snapshot)
        return checkUpdates()
      })
  )
  // An update's outcome is a toast, so the sections keep their place; the install dialog below says
  // what failed to install, from a row or from the dialog.
  createNoticeToast(() => notice()?.tone === 'alert' && notice()?.text, {
    key: 'connections-pane-error',
  })
  createNoticeToast(() => notice()?.tone === 'status' && notice()?.text, {
    key: 'connections-pane-status',
    tone: 'success',
  })
  return (
    <Show
      when={
        state().kind === 'ready'
          ? (state() as { snapshot: WorkspaceConnectionsSnapshot })
          : undefined
      }
      fallback={
        <SettingsSection
          title={
            props.part === 'harnesses'
              ? 'Harnesses'
              : props.part === 'git'
                ? 'Git hosting'
                : 'Connections on this computer'
          }
        >
          <Show
            when={state().kind !== 'loading'}
            fallback={
              <div class="p-4">
                <LoadingSkeleton label="Loading" />
              </div>
            }
          >
            <SettingsRow label="Status">
              <span role="status" class="text-sm text-muted-foreground">
                {(state() as { text: string }).text}
              </span>
            </SettingsRow>
          </Show>
        </SettingsSection>
      }
    >
      {(_ready) => (
        <>
          <Show when={showGit()}>
            <SettingsSection title="Git hosting" help="Used for clone, push and pull requests.">
              <For each={gitRows()} keyed={(row) => row.host}>
                {(row) => (
                  <ServiceRow serviceId={gitHostMark(row().host)} name={row().host}>
                    <NativeSelect
                      aria-label={`Credential for ${row().host}`}
                      value={row().value}
                      disabled={busy()}
                      options={row().options}
                      onChange={(event) => bindGitHosting(row().host, event.currentTarget.value)}
                    />
                  </ServiceRow>
                )}
              </For>
            </SettingsSection>
          </Show>
          <Show when={showHarnesses()}>
            <SettingsSection
              title="Harnesses"
              help="Found on this computer. The top one starts new sessions."
            >
              <Show
                when={accountRows().length > 0}
                fallback={<EmptyDescription role="status">No harness installed.</EmptyDescription>}
              >
                <HarnessAccountsList
                  rows={accountRows()}
                  busy={busy()}
                  updating={updating()}
                  onUpdate={props.service?.updateHarness ? updateHarness : undefined}
                />
              </Show>
              <Show when={props.service?.installHarness}>
                <For each={preferredHarnesses().filter((entry) => !installed().has(entry.id))}>
                  {(entry) => (
                    <div
                      data-slot="harness-install-row"
                      class="flex items-center justify-between gap-3 p-4"
                    >
                      <div class="flex min-w-0 items-center gap-3 text-muted-foreground">
                        <HarnessMark harnessId={entry.id} name={entry.displayName} class="size-5" />
                        <span class="truncate text-sm font-medium">{entry.displayName}</span>
                      </div>
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        disabled={installer.view(entry.id)?.state === 'installing'}
                        aria-label={`${
                          installer.view(entry.id)?.state === 'failed' ? 'Try again:' : 'Install'
                        } ${entry.displayName}`}
                        onClick={() => {
                          // Installed, it moves into the list above with its own controls.
                          const restoreFocus = keepFocus(() => harnessControl(entry.id))
                          void installer.install(entry.id).finally(restoreFocus)
                        }}
                      >
                        <Show when={installer.view(entry.id)?.state === 'installing'}>
                          <Spinner size="inline" label={false} />
                        </Show>
                        {installer.view(entry.id)?.state === 'failed' ? 'Try again' : 'Install'}
                      </Button>
                    </div>
                  )}
                </For>
                <div class="flex flex-col gap-2 p-4">
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    class="self-start"
                    onClick={() => setPicking(true)}
                  >
                    Discover more
                  </Button>
                </div>
                <HarnessInstallDialog
                  open={picking()}
                  onOpenChange={setPicking}
                  controller={installer}
                  installed={installed()}
                />
              </Show>
            </SettingsSection>
            <Show when={props.service?.launchDefaults}>
              {(launchDefaults) => (
                <HarnessLaunchDefaults service={launchDefaults()} rows={accountRows()} />
              )}
            </Show>
          </Show>
        </>
      )}
    </Show>
  )
}
