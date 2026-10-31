// Workspace settings › Connections › Provider keys. Lazy: loaded only when the
// Connections section opens. Provider keys are model provider API keys held in
// the vault of the Pi host on the workspace's machine; only the desktop app on
// that machine answers for them, and no key is ever stored in the cloud. The
// secret is write-only: it lives in a password field until it is sent once, is
// cleared on every outcome, and no list or response ever carries it back.
import type { AgentHqApiClient, ApiProviderKey, ApiProviderKeysResponse } from '@adea-ai/api-client'
import { settledData } from '@adea-ai/data'
import {
  useProviderKeysQuery,
  useCreateProviderKeyMutation,
  useRevokeProviderKeyMutation,
  useRotateProviderKeyMutation,
} from '@adea-ai/data/control-plane'
import {
  SettingsField,
  SettingsRow,
  SettingsSection,
} from '@adea-ai/ui/components/composites/settings'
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
import { Alert, AlertDescription } from '@adea-ai/ui/components/ui/alert'
import { Badge } from '@adea-ai/ui/components/ui/badge'
import { Button } from '@adea-ai/ui/components/ui/button'
import { EmptyDescription } from '@adea-ai/ui/components/ui/empty'
import { Input } from '@adea-ai/ui/components/ui/input'
import { For, Show, createSignal } from 'solid-js'

import {
  canChangeConnection,
  providerKeyDraftProblem,
  connectionDetail,
  connectionStatusLabel,
  connectionStatusTone,
  controlPlaneActionNotice,
  providerKeysLoadNotice,
  defaultConnectorRef,
  secretProblem,
} from './control-plane-settings-model'

type Notice = Readonly<{ tone: 'alert' | 'status'; text: string }>

const TITLE = 'Provider keys'
const HELP =
  "Model provider API keys, kept in this workspace's machine vault and never in the cloud. A key is sent once and never shown again."

export default function ProviderKeysPane(props: {
  client?: AgentHqApiClient
  workspaceId: string
}) {
  return (
    <Show
      when={props.client}
      fallback={
        <SettingsSection title={TITLE} help={HELP}>
          <EmptyDescription role="status">
            Provider keys are unavailable in this view.
          </EmptyDescription>
        </SettingsSection>
      }
    >
      {(client) => <ProviderKeysContent client={client()} workspaceId={props.workspaceId} />}
    </Show>
  )
}

function ProviderKeysContent(props: { client: AgentHqApiClient; workspaceId: string }) {
  const workspaceId = () => props.workspaceId
  const connections = useProviderKeysQuery(props.client, workspaceId)
  const create = useCreateProviderKeyMutation(props.client, workspaceId)
  const rotate = useRotateProviderKeyMutation(props.client, workspaceId)
  const revoke = useRevokeProviderKeyMutation(props.client, workspaceId)
  const [notice, setNotice] = createSignal<Notice>()
  const [adding, setAdding] = createSignal(false)
  const [provider, setProvider] = createSignal('')
  const [connectorRef, setConnectorRef] = createSignal('')
  const [secret, setSecret] = createSignal('')

  const page = (): ApiProviderKeysResponse | undefined => settledData(connections)
  const canManage = () => Boolean(page()?.canManage)
  const busy = () => create.isPending || rotate.isPending || revoke.isPending

  const closeAdd = () => {
    setAdding(false)
    setProvider('')
    setConnectorRef('')
    setSecret('')
  }

  const submitAdd = () => {
    const draft = { connectorRef: connectorRef(), provider: provider(), secret: secret() }
    const problem = providerKeyDraftProblem(draft)
    if (problem) {
      setNotice({ tone: 'alert', text: problem })
      return
    }
    const name = draft.provider.trim()
    setNotice(undefined)
    create.mutate(
      {
        connectorRef: draft.connectorRef.trim() || defaultConnectorRef(name),
        provider: name,
        secret: draft.secret,
      },
      {
        onError: (error) =>
          setNotice({
            tone: 'alert',
            text: controlPlaneActionNotice('Adding the provider key', error),
          }),
        onSuccess: () => {
          setNotice({ tone: 'status', text: `${name} key added.` })
          closeAdd()
        },
        onSettled: () => {
          // The secret never outlives the request, whatever the outcome.
          setSecret('')
          create.reset()
        },
      }
    )
  }

  const submitRotate = (connection: ApiProviderKey, value: string, done: () => void) => {
    const problem = secretProblem(value)
    if (problem) {
      setNotice({ tone: 'alert', text: problem })
      return
    }
    setNotice(undefined)
    rotate.mutate(
      {
        credentialId: connection.credentialId,
        input: { expectedRevision: connection.revision, secret: value },
      },
      {
        onError: (error) =>
          setNotice({
            tone: 'alert',
            text: controlPlaneActionNotice(`Rotating ${connection.provider}`, error),
          }),
        onSuccess: () =>
          setNotice({ tone: 'status', text: `${connection.provider} secret rotated.` }),
        onSettled: () => {
          done()
          rotate.reset()
        },
      }
    )
  }

  const submitRevoke = (connection: ApiProviderKey) => {
    setNotice(undefined)
    revoke.mutate(
      { credentialId: connection.credentialId },
      {
        onError: (error) =>
          setNotice({
            tone: 'alert',
            text: controlPlaneActionNotice(`Revoking ${connection.provider}`, error),
          }),
        onSuccess: () => setNotice({ tone: 'status', text: `${connection.provider} key revoked.` }),
      }
    )
  }

  return (
    <>
      <SettingsSection
        title={TITLE}
        help={HELP}
        action={
          <Show when={canManage() && !adding()}>
            <Button
              type="button"
              variant="outline"
              onClick={() => {
                setNotice(undefined)
                setAdding(true)
              }}
            >
              Add provider key…
            </Button>
          </Show>
        }
      >
        <Show
          when={page()}
          fallback={
            <EmptyDescription role="status">
              {connections.isPending
                ? 'Loading provider keys…'
                : providerKeysLoadNotice(connections.error)}
            </EmptyDescription>
          }
        >
          {(current) => (
            <Show
              when={current().connections.length > 0}
              fallback={
                <EmptyDescription role="status">
                  No provider keys on this machine yet. Add one to register a model connection.
                </EmptyDescription>
              }
            >
              <For each={current().connections}>
                {(connection) => (
                  <ConnectionRow
                    busy={busy()}
                    canManage={canManage()}
                    connection={connection}
                    onRevoke={submitRevoke}
                    onRotate={submitRotate}
                  />
                )}
              </For>
            </Show>
          )}
        </Show>
      </SettingsSection>
      <Show when={canManage() && adding()}>
        <form
          aria-label="Add a provider key"
          autocomplete="off"
          onSubmit={(event) => {
            event.preventDefault()
            submitAdd()
          }}
        >
          <SettingsSection
            title="Add a provider key"
            help="The key goes to this machine's vault once. Adea never stores it."
          >
            <SettingsField label="Provider" htmlFor="provider-key-provider">
              <Input
                id="provider-key-provider"
                maxLength={128}
                placeholder="openai"
                autocomplete="off"
                value={provider()}
                onInput={(event) => setProvider(event.currentTarget.value)}
              />
            </SettingsField>
            <SettingsField
              label="Connector reference"
              description="Defaults to connector:<provider>."
              htmlFor="provider-key-connector"
            >
              <Input
                id="provider-key-connector"
                maxLength={256}
                placeholder={defaultConnectorRef(provider().trim() || 'openai')}
                autocomplete="off"
                value={connectorRef()}
                onInput={(event) => setConnectorRef(event.currentTarget.value)}
              />
            </SettingsField>
            <SettingsField label="Secret" htmlFor="provider-key-secret">
              <Input
                id="provider-key-secret"
                type="password"
                autocomplete="new-password"
                spellcheck={false}
                maxLength={65_536}
                value={secret()}
                onInput={(event) => setSecret(event.currentTarget.value)}
              />
            </SettingsField>
            <div class="flex items-center gap-2 p-4">
              <Button type="submit" disabled={create.isPending}>
                {create.isPending ? 'Adding…' : 'Add key'}
              </Button>
              <Button type="button" variant="ghost" onClick={closeAdd}>
                Cancel
              </Button>
            </div>
          </SettingsSection>
        </form>
      </Show>
      <Show when={notice()}>
        {(current) => (
          <Alert
            class="mt-4"
            variant={current().tone === 'alert' ? 'destructive' : 'default'}
            role={current().tone === 'alert' ? 'alert' : 'status'}
          >
            <AlertDescription>{current().text}</AlertDescription>
          </Alert>
        )}
      </Show>
    </>
  )
}

function ConnectionRow(props: {
  busy: boolean
  canManage: boolean
  connection: ApiProviderKey
  onRevoke: (connection: ApiProviderKey) => void
  onRotate: (connection: ApiProviderKey, secret: string, done: () => void) => void
}) {
  const [rotating, setRotating] = createSignal(false)
  const [secret, setSecret] = createSignal('')
  const finishRotate = () => {
    setSecret('')
    setRotating(false)
  }
  return (
    <>
      <SettingsRow
        label={props.connection.provider}
        description={connectionDetail(props.connection)}
      >
        <div class="flex flex-wrap items-center justify-end gap-2">
          <Badge variant={connectionStatusTone(props.connection)}>
            {connectionStatusLabel(props.connection)}
          </Badge>
          <Show when={props.canManage && canChangeConnection(props.connection)}>
            <Button
              type="button"
              variant="outline"
              size="sm"
              aria-label={`Rotate the ${props.connection.provider} secret`}
              disabled={props.busy}
              onClick={() => setRotating(true)}
            >
              Rotate
            </Button>
            <AlertDialog>
              <AlertDialogTrigger
                as={Button}
                type="button"
                variant="ghost"
                size="sm"
                aria-label={`Revoke the ${props.connection.provider} key`}
                disabled={props.busy}
              >
                Revoke
              </AlertDialogTrigger>
              <AlertDialogContent>
                <AlertDialogHeader>
                  <AlertDialogTitle>Revoke the {props.connection.provider} key?</AlertDialogTitle>
                  <AlertDialogDescription>
                    This machine's vault revokes every revision of the key and its outstanding
                    leases at once, and model connections that use it stop working. This cannot be
                    undone; add a new key to restore access.
                  </AlertDialogDescription>
                </AlertDialogHeader>
                <AlertDialogFooter>
                  <AlertDialogCancel as={Button} type="button" variant="outline">
                    Keep key
                  </AlertDialogCancel>
                  <AlertDialogAction
                    as={Button}
                    type="button"
                    variant="destructive"
                    onClick={() => props.onRevoke(props.connection)}
                  >
                    Revoke
                  </AlertDialogAction>
                </AlertDialogFooter>
              </AlertDialogContent>
            </AlertDialog>
          </Show>
        </div>
      </SettingsRow>
      <Show when={rotating()}>
        <form
          aria-label={`Rotate the ${props.connection.provider} secret`}
          autocomplete="off"
          onSubmit={(event) => {
            event.preventDefault()
            props.onRotate(props.connection, secret(), finishRotate)
          }}
        >
          <SettingsRow
            orientation="vertical"
            label={`New ${props.connection.provider} secret`}
            help="Stores the new key as the next revision on this machine."
          >
            <div class="flex items-center gap-2">
              <Input
                class="min-w-0 flex-1"
                type="password"
                autocomplete="new-password"
                spellcheck={false}
                maxLength={65_536}
                value={secret()}
                onInput={(event) => setSecret(event.currentTarget.value)}
              />
              <Button type="submit" disabled={props.busy}>
                Rotate secret
              </Button>
              <Button type="button" variant="ghost" onClick={finishRotate}>
                Cancel
              </Button>
            </div>
          </SettingsRow>
        </form>
      </Show>
    </>
  )
}
