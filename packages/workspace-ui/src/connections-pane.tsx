// Workspace settings › Providers (harnesses) and › Connections (git hosting) (ADR 0012). Lazy:
// loaded only when the section opens. Reads and writes go through the injected desktop service
// (the authenticated Dev Runtime command path); ids and labels only — no
// secret ever enters this view. Without the service (web-only) the pane
// renders the typed unavailable state instead of dead controls.
import { SettingsRow, SettingsSection } from '@adea-ai/ui/components/composites/settings'
import { Alert, AlertDescription } from '@adea-ai/ui/components/ui/alert'
import { Button } from '@adea-ai/ui/components/ui/button'
import { EmptyDescription } from '@adea-ai/ui/components/ui/empty'
import { NativeSelect } from '@adea-ai/ui/components/ui/native-select'
import { For, Show, createSignal, onMount } from 'solid-js'

import { HarnessAccountsList } from './harness-accounts-list'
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

type PaneState =
  | Readonly<{ kind: 'loading' }>
  | Readonly<{ kind: 'ready'; snapshot: WorkspaceConnectionsSnapshot }>
  | Readonly<{ kind: 'unavailable'; text: string }>

type Notice = Readonly<{ tone: 'status' | 'alert'; text: string }>

/**
 * `part` picks what this device's connections show: the harnesses (Settings › Providers) or the
 * git hosts (Settings › Connections). Both by default.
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
  const [busy, setBusy] = createSignal(false)
  const [addingFor, setAddingFor] = createSignal<string>()
  const [draftCredential, setDraftCredential] = createSignal('')

  const load = async (): Promise<void> => {
    const service = props.service
    if (!service) return
    try {
      setState({ kind: 'ready', snapshot: await service.load() })
    } catch (error) {
      setState({
        kind: 'unavailable',
        text: isConnectionsUnavailable(error)
          ? CONNECTIONS_UNAVAILABLE_TEXT
          : connectionsNotice('Loading connections', error),
      })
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
  onMount(() => void load().then(checkUpdates))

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
        ? `${host} now uses the device default.`
        : `${host} now uses the selected credential in this workspace.`
    )

  const [updating, setUpdating] = createSignal<string>()
  const updateHarness = (row: HarnessAccountRow) => {
    const update = props.service?.updateHarness
    if (!update || updating()) return
    setUpdating(row.harnessId)
    void mutate(
      `Updating ${row.displayName}`,
      () => update({ harnessId: row.harnessId }),
      `${row.displayName} updated.`
    ).finally(() => setUpdating(undefined))
  }

  const bindAccount = (row: HarnessAccountRow, value: string) => {
    const family = row.accountFamily
    if (!family) return
    void mutate(
      'Changing the harness account',
      () =>
        props.service!.setHarnessAccount({
          harnessId: family,
          profileId: value === DEVICE_DEFAULT_VALUE ? null : value,
          expectedVersion: version(),
        }),
      value === DEVICE_DEFAULT_VALUE
        ? `${row.displayName} now uses the device default.`
        : `${row.displayName} now uses the selected account in this workspace.`
    )
  }

  const openAdd = (row: HarnessAccountRow) => {
    setAddingFor(row.harnessId)
    setDraftCredential(row.accountCredentials[0]?.value ?? '')
    setNotice(undefined)
  }

  const saveAccount = (row: HarnessAccountRow) => {
    const credentialRefId = draftCredential()
    // The account is named after its key; nobody names it by hand.
    const label = row.accountCredentials
      .find((option) => option.value === credentialRefId)
      ?.label.slice(0, 80)
      .trim()
    if (!label) {
      setNotice({
        tone: 'alert',
        text: 'Choose the key this account uses first.',
      })
      return
    }
    const family = row.accountFamily
    if (!family) return
    void mutate(
      'Adding the account',
      async () => {
        const profile = await props.service!.createAccountProfile({
          harnessId: family,
          label,
          credentialRefId,
        })
        await props.service!.setHarnessAccount({
          harnessId: family,
          profileId: profile.id,
          expectedVersion: version(),
        })
        setAddingFor(undefined)
      },
      `${label} added and selected for ${row.displayName} in this workspace.`
    )
  }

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
                : 'Device connections'
          }
        >
          <SettingsRow label="Status">
            <span role="status" class="text-sm text-muted-foreground">
              {state().kind === 'loading' ? 'Loading…' : (state() as { text: string }).text}
            </span>
          </SettingsRow>
        </SettingsSection>
      }
    >
      {(ready) => (
        <>
          <Show when={showGit()}>
            <SettingsSection title="Git hosting" help="Used for clone, push and pull requests.">
              <For each={gitHostingRows(ready().snapshot)}>
                {(row) => (
                  <ServiceRow serviceId={gitHostMark(row.host)} name={row.host}>
                    <NativeSelect
                      aria-label={`Credential for ${row.host}`}
                      value={row.value}
                      disabled={busy()}
                      options={row.options}
                      onChange={(event) => bindGitHosting(row.host, event.currentTarget.value)}
                    />
                  </ServiceRow>
                )}
              </For>
            </SettingsSection>
          </Show>
          <Show when={showHarnesses()}>
            <SettingsSection
              title="Harnesses"
              help="Found on this machine. The top one starts new sessions."
            >
              <Show
                when={harnessAccountRows(ready().snapshot).length > 0}
                fallback={<EmptyDescription role="status">No harness installed.</EmptyDescription>}
              >
                <HarnessAccountsList
                  rows={harnessAccountRows(ready().snapshot)}
                  busy={busy()}
                  onBind={bindAccount}
                  onAddAccount={openAdd}
                  updating={updating()}
                  onUpdate={props.service?.updateHarness ? updateHarness : undefined}
                  addForm={(row) => (
                    <Show when={addingFor() === row.harnessId}>
                      <div class="flex flex-col gap-2 border-t border-border bg-muted/30 p-3 sm:pl-20">
                        <div class="flex flex-wrap items-center gap-2">
                          <Show
                            when={row.accountCredentials.length > 0}
                            fallback={
                              <span class="text-sm text-muted-foreground">
                                No API key in this device’s vault for {row.displayName} yet.
                              </span>
                            }
                          >
                            <NativeSelect
                              aria-label="Account credential"
                              value={draftCredential()}
                              options={row.accountCredentials}
                              onChange={(event) => setDraftCredential(event.currentTarget.value)}
                            />
                          </Show>
                          <Button
                            type="button"
                            size="sm"
                            disabled={busy() || row.accountCredentials.length === 0}
                            onClick={() => saveAccount(row)}
                          >
                            Save
                          </Button>
                          <Button
                            type="button"
                            size="sm"
                            variant="ghost"
                            onClick={() => setAddingFor(undefined)}
                          >
                            Cancel
                          </Button>
                        </div>
                      </div>
                    </Show>
                  )}
                />
              </Show>
            </SettingsSection>
          </Show>
          <Show when={notice()}>
            {(current) => (
              <Alert
                variant={current().tone === 'alert' ? 'destructive' : 'default'}
                role={current().tone === 'alert' ? 'alert' : 'status'}
              >
                <AlertDescription>{current().text}</AlertDescription>
              </Alert>
            )}
          </Show>
        </>
      )}
    </Show>
  )
}
