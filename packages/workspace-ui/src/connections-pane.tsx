// Workspace settings › Connections (ADR 0012). Lazy: loaded only when the
// section opens. Reads and writes go through the injected desktop service
// (the authenticated Dev Runtime command path); ids and labels only — no
// secret ever enters this view. Without the service (web-only) the pane
// renders the typed unavailable state instead of dead controls.
import { SettingsRow, SettingsSection } from '@adea-ai/ui/components/composites/settings'
import { Alert, AlertDescription } from '@adea-ai/ui/components/ui/alert'
import { Button } from '@adea-ai/ui/components/ui/button'
import { EmptyDescription } from '@adea-ai/ui/components/ui/empty'
import { Input } from '@adea-ai/ui/components/ui/input'
import { NativeSelect } from '@adea-ai/ui/components/ui/native-select'
import { For, Show, createSignal, onMount } from 'solid-js'

import { HarnessAccountsList } from './harness-accounts-list'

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

export function ConnectionsPane(props: { service?: WorkspaceConnectionsService }) {
  const [state, setState] = createSignal<PaneState>(
    props.service
      ? { kind: 'loading' }
      : { kind: 'unavailable', text: CONNECTIONS_UNAVAILABLE_TEXT }
  )
  const [notice, setNotice] = createSignal<Notice>()
  const [busy, setBusy] = createSignal(false)
  const [addingFor, setAddingFor] = createSignal<string>()
  const [draftLabel, setDraftLabel] = createSignal('')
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
  onMount(() => void load())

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

  const bindAccount = (row: HarnessAccountRow, value: string) =>
    void mutate(
      'Changing the harness account',
      () =>
        props.service!.setHarnessAccount({
          harnessId: row.harnessId,
          profileId: value === DEVICE_DEFAULT_VALUE ? null : value,
          expectedVersion: version(),
        }),
      value === DEVICE_DEFAULT_VALUE
        ? `${row.displayName} now uses the device default.`
        : `${row.displayName} now uses the selected account in this workspace.`
    )

  const openAdd = (row: HarnessAccountRow) => {
    setAddingFor(row.harnessId)
    setDraftLabel('')
    setDraftCredential(row.accountCredentials[0]?.value ?? '')
    setNotice(undefined)
  }

  const saveAccount = (row: HarnessAccountRow) => {
    const label = draftLabel().trim()
    const credentialRefId = draftCredential()
    if (label.length === 0 || credentialRefId === '') {
      setNotice({ tone: 'alert', text: 'Name the account and choose its credential first.' })
      return
    }
    void mutate(
      'Adding the account',
      async () => {
        const profile = await props.service!.createAccountProfile({
          harnessId: row.harnessId,
          label,
          credentialRefId,
        })
        await props.service!.setHarnessAccount({
          harnessId: row.harnessId,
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
        <SettingsSection title="Device connections">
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
          <SettingsSection
            title="Git hosting"
            help="The credential used to clone, fetch, push and open pull requests. “Use device default” keeps this device’s own git sign-in."
          >
            <For each={gitHostingRows(ready().snapshot)}>
              {(row) => (
                <SettingsRow label={row.host}>
                  <NativeSelect
                    aria-label={`Credential for ${row.host}`}
                    value={row.value}
                    disabled={busy()}
                    options={row.options}
                    onChange={(event) => bindGitHosting(row.host, event.currentTarget.value)}
                  />
                </SettingsRow>
              )}
            </For>
          </SettingsSection>
          <SettingsSection
            title="Harness accounts"
            help="The harnesses installed on this machine, found automatically. The top one starts new sessions: drag to reorder, or use Make default. Each row picks the account that harness uses in this workspace."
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
                addForm={(row) => (
                  <Show when={addingFor() === row.harnessId}>
                    <div class="flex flex-col gap-2 border-t border-border bg-muted/30 p-3 sm:pl-20">
                      <div class="flex flex-wrap items-center gap-2">
                        <Input
                          aria-label="Account name"
                          class="w-48 max-w-full"
                          maxLength={80}
                          value={draftLabel()}
                          placeholder="Account name"
                          onInput={(event) => setDraftLabel(event.currentTarget.value)}
                        />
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
