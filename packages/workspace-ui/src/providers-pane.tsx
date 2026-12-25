// Workspace settings › Providers. Lazy: loaded only when the Providers section
// opens. Two ways to add a provider and nothing to type but a key:
//
// - Sign in: runs Claude Code's or Codex's own CLI sign-in on this machine; the CLI opens the
//   browser and keeps the tokens, so Adea never sees them.
// - API key: pick a provider from the catalog and paste its key. The key goes once to the vault
//   of this machine's Pi host, never to the cloud, and is cleared from the window on every
//   outcome. The machine then registers the model connection, and the first provider becomes the
//   lead's model, so the key is usable the moment it is added.
import { keepFocusWhile } from '@adea-ai/app-ui/lib/focus-when-drawn'
import type { AgentHqApiClient, ApiProviderKey, ApiProviderKeyScope } from '@adea-ai/api-client'
import { settledData } from '@adea-ai/data'
import {
  controlPlaneQueryKeys,
  useCreateProviderKeyMutation,
  useProviderKeysQuery,
  useRevokeProviderKeyMutation,
  useRotateProviderKeyMutation,
} from '@adea-ai/data/control-plane'
import {
  useCreateModelConnectionMutation,
  useModelConnectionsQuery,
  useRevokeModelConnectionMutation,
  useSetWorkspaceModelDefaultsMutation,
  useWorkspaceModelDefaultsQuery,
} from '@adea-ai/data/model-connections'
import type { ConnectableHarness } from '@adea-ai/types/dev-runtime'
import { apiKeyProvider, providerName } from '@adea-ai/types/model-providers'
import { ActionButton } from '@adea-ai/ui/components/composites/action-button'
import { SettingsRow, SettingsSection } from '@adea-ai/ui/components/composites/settings'
import { createNoticeToast, notify } from '@adea-ai/app-ui/lib/notify'
import { Spinner } from '@adea-ai/ui/components/ui/spinner'
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@adea-ai/ui/components/ui/alert-dialog'
import { Badge } from '@adea-ai/ui/components/ui/badge'
import { Button } from '@adea-ai/ui/components/ui/button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@adea-ai/ui/components/ui/dropdown-menu'
import { EmptyDescription } from '@adea-ai/ui/components/ui/empty'
import { Input } from '@adea-ai/ui/components/ui/input'
import { Item, ItemTitle } from '@adea-ai/ui/components/ui/item'
import { Label } from '@adea-ai/ui/components/ui/label'
import { ModalDialog } from '@adea-ai/ui/components/ui/modal-dialog'
import { NativeSelect } from '@adea-ai/ui/components/ui/native-select'
import {
  Combobox,
  ComboboxContent,
  ComboboxControl,
  ComboboxInput,
  ComboboxItem,
  ComboboxTrigger,
} from '@adea-ai/ui/components/ui/combobox'
import { Ellipsis, KeyRound, LogIn, Plus, Trash2 } from '@lucide/solid'
import { useQueryClient } from '@tanstack/solid-query'
import {
  For,
  Match,
  Show,
  Switch,
  createEffect,
  createMemo,
  createSignal,
  flush,
  onCleanup,
  onSettled,
} from 'solid-js'
import { type JSX } from '@solidjs/web'

import {
  canChangeConnection,
  connectionDetail,
  connectionStatusLabel,
  connectionStatusTone,
  controlPlaneActionNotice,
  piHostStartable,
  providerKeysLoadNotice,
  secretProblem,
} from './control-plane-settings-model'
import type { UsageLimitsService, WorkspaceConnectionsService } from './platform'
import {
  ModelSetupError,
  providerLeadMissing,
  providerSetupNeeded,
  setUpProviderModels,
  type ModelSetupPort,
  type ModelSetupResult,
} from './provider-model-setup'
import { focusWithAttentionOnMount } from './focus-attention'
import { inheritMachineKeys } from './inherited-key-setup'
import { pickedProviderKey, pickProviderKey } from './provider-key-choice'
import { markProviderSetupPending, providerSetupPending } from './provider-setup-pending'
import { addProviderRequested, takeAddProviderRequest } from './provider-setup-intent'
import {
  apiKeyProviderOptions,
  connectedKeys,
  firstOpenProvider,
  keyInUse,
  keyName,
  keyNameProblem,
  leadNoticeCurrent,
  nextKeyName,
  providerConnections,
  providerKeyGroups,
  signInRows,
  signInStatusText,
  type ProviderKeyGroup,
  type SignInRow,
} from './providers-model'
import { ProviderMark } from './provider-mark'
import { createClientRequestId } from './request-id'
import { UsageLimitsPane, usageConnectedElsewhere } from './usage-limits-pane'
import { markWorkspaceLeadChanged } from './workspace-lead-revision'
import { LoadingSkeleton } from '@adea-ai/app-ui/components/loading-skeleton'

/**
 * `leadModel`: the lead model the notice announces. The notice is about that lead only, so it
 * clears once the saved lead default names a different model (see `leadNoticeCurrent`).
 */
type Notice = Readonly<{ tone: 'alert' | 'status'; text: string; leadModel?: string }>
type ReadyResult = Extract<ModelSetupResult, { kind: 'ready' }>

const ROLE_NAMES = { lead: 'the lead', child: 'tasks', direct: 'direct sessions' } as const

function joinNames(names: readonly string[]): string {
  if (names.length <= 1) return names[0] ?? ''
  return `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`
}

/** What a key replacement did to the models that used the old key. */
function replacedNotice(name: string, result: ReadyResult): string {
  const moved = result.moved.map((role) => ROLE_NAMES[role])
  const parts = [`${name} key replaced.`]
  if (moved.length > 0) {
    const names = joinNames(moved)
    parts.push(`${names.charAt(0).toUpperCase()}${names.slice(1)} now use the new key.`)
  }
  if (result.leadModel) parts.push(`The lead now uses ${result.leadModel}.`)
  if (result.kept > 0) parts.push('The old connection could not be removed yet.')
  return parts.join(' ')
}

/** Said after a setup that left the workspace with no lead model to choose from several. */
const CHOOSE_LEAD = 'Choose a model for the lead in Agent models.'

/**
 * Why the machine refused, in the person's terms, when it said. READINESS_UNAVAILABLE is also what
 * any unreadable answer becomes, so it says nothing more than the retry does.
 */
function refusalText(name: string, reason: ModelSetupError['reason']): string | undefined {
  switch (reason) {
    case 'PROVIDER_POLICY_DENIED':
      return `${name} did not accept the key. Check it, then replace it on its row.`
    case 'QUOTA_EXHAUSTED':
      return `${name} says the key has no quota left.`
    case 'CREDENTIAL_MISSING':
    case 'CREDENTIAL_EXPIRED':
    case 'CREDENTIAL_REVOKED':
    case 'CREDENTIAL_REVISION_CHANGED':
      return 'The saved key changed or is gone. Add it again.'
    case 'MODEL_UNAVAILABLE':
    case 'INCOMPATIBLE_HARNESS':
    case 'INCOMPATIBLE_LOCATION':
    case 'AUTH_MODE_UNSUPPORTED':
      return `None of ${name}'s models can run Octy on this computer.`
    default:
      return undefined
  }
}

/** How far a failed setup got, why, and how to finish it. */
function modelSetupNotice(name: string, error: unknown): string {
  const retry = 'Use Set up models on its row to try again.'
  const setup = error instanceof ModelSetupError ? error : undefined
  // This computer's Pi host did not answer: nothing was refused, so it can be tried once it serves.
  if (setup?.hostDown)
    return `The ${name} key is saved, but this computer's models can't be set up right now. ${setup.hostDown} ${retry}`
  const why = refusalText(name, setup?.reason)
  const tail = why ? `${why} ${retry}` : retry
  // Registered already: only the lead choice or the defaults are left to finish.
  if (setup?.connection)
    return `${name} models are registered, but the default models could not be updated. ${tail}`
  return `The ${name} key is saved, but its models could not be set up. ${tail}`
}
type Step = 'choose' | 'sign-in' | 'api-key'

/**
 * What a subscription sign-in is used for. It runs that harness's own sessions; Octy runs on the Pi
 * host, which takes API keys only, so a signed-in Claude or ChatGPT plan never gives Octy a model.
 */
function signedInUse(harnessId: string): string {
  return `Runs ${harnessId === 'codex' ? 'Codex' : 'Claude Code'} sessions. Octy needs an API key.`
}

const HELP = 'Model providers for your agents. Keys stay on this computer.'
const MACHINE_HELP = 'Keys every workspace on this computer uses. They never leave it.'
const WORKSPACE_HELP =
  "Keys only this workspace uses. A key here replaces this computer's key for the same provider."

/** The section's title and help for a scope. */
function scopeCopy(scope: ApiProviderKeyScope, overrides: boolean) {
  if (scope === 'machine') return { title: 'Providers', help: MACHINE_HELP }
  return overrides
    ? { title: 'Provider keys', help: WORKSPACE_HELP }
    : { title: 'Providers', help: HELP }
}

export default function ProvidersPane(props: {
  client?: AgentHqApiClient
  workspaceId: string
  connections?: WorkspaceConnectionsService
  /** Usage limits, drawn under the providers with the same sign-ins and keys. */
  usageLimits?: UsageLimitsService
  /**
   * `machine`: this computer's own keys, which every workspace inherits (Machines › Providers).
   * `workspace` (default): the workspace's own keys, with inherited copies marked.
   */
  scope?: ApiProviderKeyScope
  /** Shown as a workspace's overrides: its own keys, titled and explained as such. */
  overrides?: boolean
  /** Pi Roam's own providers are listed above this pane. */
  besideRoam?: boolean
}) {
  const copy = () => scopeCopy(props.scope ?? 'workspace', props.overrides === true)
  return (
    <Show
      when={props.client}
      keyed
      fallback={
        <>
          <SettingsSection title={copy().title} help={copy().help}>
            <EmptyDescription role="status">Manage providers in ADEA Desktop.</EmptyDescription>
          </SettingsSection>
          <Show when={props.usageLimits}>
            {(service) => <UsageLimitsPane service={service()} />}
          </Show>
        </>
      }
    >
      {(client) => (
        // One workspace for its whole life: adding a key takes several steps, and a workspace
        // switched to in between must not get the rest of them.
        <Show when={props.workspaceId} keyed>
          {(workspaceId) => (
            <ProvidersContent
              client={client}
              workspaceId={workspaceId}
              scope={props.scope ?? 'workspace'}
              overrides={props.overrides === true}
              besideRoam={props.besideRoam === true}
              {...(props.connections ? { connections: props.connections } : {})}
              {...(props.usageLimits ? { usageLimits: props.usageLimits } : {})}
            />
          )}
        </Show>
      )}
    </Show>
  )
}

function ProvidersContent(props: {
  client: AgentHqApiClient
  workspaceId: string
  scope: ApiProviderKeyScope
  overrides: boolean
  besideRoam: boolean
  connections?: WorkspaceConnectionsService
  usageLimits?: UsageLimitsService
}) {
  const workspaceId = () => props.workspaceId
  const machine = props.scope === 'machine'
  const keys = useProviderKeysQuery(props.client, workspaceId, props.scope)
  const create = useCreateProviderKeyMutation(props.client, workspaceId, props.scope)
  const rotate = useRotateProviderKeyMutation(props.client, workspaceId, props.scope)
  const revoke = useRevokeProviderKeyMutation(props.client, workspaceId, props.scope)
  const queryClient = useQueryClient()
  const sectionCopy = scopeCopy(props.scope, props.overrides)
  /**
   * The workspace's copies of this machine's keys, as the last copy run left them. Machine keys
   * are used through these: their models are set up, and picked, on the copy.
   */
  const [copies, setCopies] = createSignal<readonly ApiProviderKey[]>([])
  /** Copies this machine's keys into the workspace now. Undefined when its host cannot answer. */
  const syncCopies = async () => {
    try {
      const synced = await props.client.syncMachineProviderKeys(props.workspaceId)
      setCopies(synced.inherited)
      await queryClient.invalidateQueries({
        queryKey: controlPlaneQueryKeys.providerKeys(props.workspaceId),
      })
      return synced
    } catch {
      return undefined
    }
  }
  /** The workspace's copy of a machine key; a workspace key is its own copy. */
  const copyOf = (key: ApiProviderKey): ApiProviderKey | undefined =>
    machine ? copies().find((entry) => entry.connectorRef === key.connectorRef) : key
  const models = useModelConnectionsQuery(props.client, workspaceId)
  const defaults = useWorkspaceModelDefaultsQuery(props.client, workspaceId)
  /** The workspace's own list answers only while its Pi host serves; it is asked until then. */
  const served = machine ? useProviderKeysQuery(props.client, workspaceId) : undefined
  createEffect(
    () => served?.isSuccess === true,
    (serving) => {
      if (!serving) return
      void inheritMachineKeys(props.client, queryClient, props.workspaceId).then(syncCopies)
      if (models.isError) void models.refetch()
      if (defaults.isError) void defaults.refetch()
    }
  )
  const register = useCreateModelConnectionMutation(props.client, workspaceId)
  const disconnect = useRevokeModelConnectionMutation(props.client, workspaceId)
  const saveDefaults = useSetWorkspaceModelDefaultsMutation(props.client, workspaceId)

  const [notice, showNotice] = createSignal<Notice>()
  let closed = false
  onCleanup(() => {
    closed = true
  })
  /** Settings may close before a key's setup ends: its outcome is said all the same. */
  const setNotice = (next: Notice | undefined) => {
    if (!closed) showNotice(next)
    else if (next) notify(next.tone === 'alert' ? 'error' : 'success', next.text)
  }
  // The outcome of the last action, as a toast: a bar under the list would move the pane.
  createNoticeToast(() => (notice()?.tone === 'alert' ? notice()?.text : undefined), {
    key: 'providers-notice-error',
  })
  createNoticeToast(() => (notice()?.tone === 'status' ? notice()?.text : undefined), {
    key: 'providers-notice',
    tone: 'success',
  })
  /** Refuses what was typed. The toast shows again when the same thing is refused twice. */
  const refuse = (text: string) => {
    setNotice(undefined)
    flush()
    setNotice({ tone: 'alert', text })
    return false
  }
  const [step, setStep] = createSignal<Step>()
  const [harnesses, setHarnesses] = createSignal<readonly ConnectableHarness[]>()
  const [signingIn, markSigningIn] = createSignal<string>()
  const setSigningIn = keepFocusWhile<string | undefined>(markSigningIn)
  const [busy, markBusy] = createSignal(false)
  let addProvider: HTMLButtonElement | undefined
  /** The provider an action is changing. Its row is drawn again with the new list of keys. */
  let changing: string | undefined
  const setBusy = keepFocusWhile(
    markBusy,
    () =>
      (changing &&
        document.querySelector<HTMLElement>(
          `[data-provider="${CSS.escape(changing)}"] [data-provider-key-actions]`
        )) ||
      addProvider
  )
  const [starting, markStarting] = createSignal(false)
  const setStarting = keepFocusWhile(markStarting)
  // "Add provider key" elsewhere (the Agent view with no model) lands here on the Add provider step.
  createEffect(
    () => addProviderRequested(),
    (requested) => {
      if (requested && takeAddProviderRequest() && step() === undefined) {
        setNotice(undefined)
        setStep('choose')
      }
    }
  )
  /** The Pi host holds the keys: Start asks the desktop to start it, then lists them again. */
  const startHost = async () => {
    setStarting(true)
    try {
      await props.client.startPiHost(props.workspaceId)
    } catch (error) {
      // The refetch below reads the host's reason again; the console keeps the refusal.
      console.warn('ADEA: the Pi host did not start', error)
    } finally {
      await keys.refetch()
      // The models live behind the host too: read them again with it.
      void models.refetch()
      void defaults.refetch()
      setStarting(false)
    }
  }

  const page = () => settledData(keys)
  const canManage = () => Boolean(page()?.canManage)
  const listed = () => connectedKeys(page()?.connections ?? [])
  const groups = () => providerKeyGroups(page()?.connections ?? [])
  const inUse = (group: ProviderKeyGroup) => {
    const picked = pickedProviderKey(props.workspaceId, group.provider)
    if (!machine) return keyInUse(group, picked)
    // The workspace remembers the copy it uses; the row shows the machine key that copy came from.
    const source = group.keys.find((key) => copyOf(key)?.credentialId === picked)
    return keyInUse(group, source?.credentialId ?? picked)
  }
  /** The provider the Add key dialog opens on, when a provider row's + opened it. */
  const [addFor, setAddFor] = createSignal<string>()

  const readHarnesses = () => {
    const service = props.connections
    if (!service) return
    service
      .load()
      .then((snapshot) => setHarnesses(snapshot.connections.availableHarnesses))
      .catch(() => setHarnesses((current) => current ?? []))
  }
  onSettled(readHarnesses)
  // Read again for the dialog: this computer may not have looked for its tools yet the first time,
  // and one installed or signed in to since would still read as missing.
  createEffect(
    () => step() === 'choose',
    (choosing) => {
      if (choosing) readHarnesses()
    }
  )

  /** Keys whose model setup failed, kept on this device so their rows still offer Set up models. */
  const markUnset = (credentialId: string, value: boolean) =>
    markProviderSetupPending(props.workspaceId, credentialId, value)

  const port: ModelSetupPort = {
    inventory: async () => {
      const result = await models.refetch()
      // The query's own error keeps the machine's code, so setup can say why (a Pi host down).
      if (result.isError || !result.data)
        throw result.error ?? new Error('model inventory unavailable')
      return result.data
    },
    defaults: async () => {
      const result = await defaults.refetch()
      if (result.isError || !result.data)
        throw result.error ?? new Error('model defaults unavailable')
      return result.data
    },
    register: async (input) => (await register.mutateAsync(input)).connection,
    revoke: (connection, idempotencyKey) =>
      disconnect.mutateAsync({
        connectionRef: connection.connectionRef,
        expectedRevision: connection.revision,
        idempotencyKey,
      }),
    saveDefaults: (input) => saveDefaults.mutateAsync(input),
    requestId: createClientRequestId,
  }

  /** Sets up the key's models and says how far that got. True when the models are usable. */
  const setUpModels = async (key: ApiProviderKey, done: (result: ReadyResult) => string) => {
    const name = providerName(key.provider)
    try {
      const result = await setUpProviderModels(port, key)
      markWorkspaceLeadChanged(props.workspaceId)
      if (result.kind === 'unavailable') {
        markUnset(key.credentialId, true)
        setNotice({
          tone: 'alert',
          text: `The ${name} key is saved, but this computer's models can't be set up right now. Use Set up models on its row to try again.`,
        })
        return false
      }
      markUnset(key.credentialId, false)
      setNotice({
        tone: 'status',
        // Setup leaves the lead unset rather than guess among several models.
        text: result.chooseLead ? `${done(result)} ${CHOOSE_LEAD}` : done(result),
        ...(result.leadModel ? { leadModel: result.leadModel } : {}),
      })
      return true
    } catch (error) {
      // The notice keeps to the person's terms; the log keeps where it stopped and the machine's
      // reason code (never the key), so a failure can be traced from the app's log.
      console.warn('ADEA: model setup failed', {
        provider: key.provider,
        stage: error instanceof ModelSetupError ? error.stage : 'unknown',
        reason: error instanceof ModelSetupError ? (error.reason ?? 'none') : 'none',
        hostDown: error instanceof ModelSetupError && error.hostDown !== undefined,
        registered: error instanceof ModelSetupError && error.connection !== undefined,
      })
      markWorkspaceLeadChanged(props.workspaceId)
      markUnset(key.credentialId, true)
      setNotice({ tone: 'alert', text: modelSetupNotice(name, error) })
      return false
    }
  }

  /**
   * A machine key changed: copy it into this workspace and set its models up on the copy, as for
   * a key added here. A workspace with its own key for the provider keeps using that one.
   */
  const setUpMachineKey = async (
    key: ApiProviderKey,
    done: (result: ReadyResult) => string,
    pick: boolean
  ): Promise<boolean> => {
    const name = providerName(key.provider)
    const synced = await syncCopies()
    const target =
      synced?.changed.find((entry) => entry.connectorRef === key.connectorRef) ?? copyOf(key)
    if (!target) {
      const ownKey = connectedKeys(settledData(served!)?.connections ?? []).some(
        (entry) => entry.provider === key.provider
      )
      setNotice({
        tone: 'status',
        text: synced
          ? ownKey
            ? `${name} is saved for this computer. This workspace keeps its own ${name} key.`
            : `${name} is saved for this computer. This workspace does not use it.`
          : `${name} is saved for this computer. Each workspace gets it when its Pi host runs.`,
      })
      return false
    }
    if (pick) pickProviderKey(props.workspaceId, key.provider, target.credentialId)
    return setUpModels(target, done)
  }

  const addKey = async (provider: string, pasted: string, keyLabel?: string): Promise<boolean> => {
    // A copied key often brings the spaces around it; no provider's key has any.
    const secret = pasted.trim()
    const problem =
      secretProblem(secret) ??
      (keyLabel === undefined
        ? undefined
        : keyNameProblem(page()?.connections ?? [], provider, keyLabel))
    if (problem) return refuse(problem)
    const name = providerName(provider)
    changing = provider
    setBusy(true)
    setNotice(undefined)
    try {
      const created = await create.mutateAsync({
        provider,
        secret,
        ...(keyLabel === undefined ? {} : { name: keyLabel }),
      })
      const connected = (result: ReadyResult) =>
        result.leadModel
          ? `${name} connected. The lead now uses ${result.leadModel}.`
          : keyLabel === undefined
            ? `${name} connected.`
            : `${name} now uses the ${keyLabel} key.`
      // A new key is the one the provider uses from now on: its setup moves the defaults onto it.
      // The key is saved either way, so the dialog closes; the notice says how far setup got.
      if (machine) {
        await setUpMachineKey(created.connection, connected, true)
        return true
      }
      pickProviderKey(props.workspaceId, provider, created.connection.credentialId)
      await setUpModels(created.connection, connected)
      // A key of the workspace's own replaces this computer's copy for the provider.
      void syncCopies()
      return true
    } catch (error) {
      setNotice({ tone: 'alert', text: controlPlaneActionNotice(`Connecting ${name}`, error) })
      // Often the list is behind: a key changed in another window. The next try needs it as it is.
      void keys.refetch()
      return false
    } finally {
      create.reset()
      setBusy(false)
    }
  }

  const replaceKey = async (key: ApiProviderKey, pasted: string): Promise<boolean> => {
    const secret = pasted.trim()
    const problem = secretProblem(secret)
    if (problem) return refuse(problem)
    const name = providerName(key.provider)
    changing = key.provider
    setBusy(true)
    setNotice(undefined)
    try {
      const rotated = await rotate.mutateAsync({
        credentialId: key.credentialId,
        input: { expectedRevision: key.revision, secret },
      })
      if (machine)
        await setUpMachineKey(rotated.connection, (result) => replacedNotice(name, result), false)
      else await setUpModels(rotated.connection, (result) => replacedNotice(name, result))
      return true
    } catch (error) {
      setNotice({
        tone: 'alert',
        text: controlPlaneActionNotice(`Replacing the ${name} key`, error),
      })
      void keys.refetch()
      return false
    } finally {
      rotate.reset()
      setBusy(false)
    }
  }

  /** Finishes model setup for a saved key, without the key: the retry for a partial setup. */
  const retrySetup = async (key: ApiProviderKey) => {
    const name = providerName(key.provider)
    changing = key.provider
    setBusy(true)
    setNotice(undefined)
    try {
      const target = copyOf(key)
      if (!target) return
      await setUpModels(target, (result) =>
        result.leadModel
          ? `${name} models are set up. The lead now uses ${result.leadModel}.`
          : `${name} models are set up.`
      )
    } finally {
      setBusy(false)
    }
  }

  /** Moves the provider onto another of its saved keys: the same setup a new key gets. */
  const useKey = async (key: ApiProviderKey) => {
    const name = providerName(key.provider)
    changing = key.provider
    setBusy(true)
    setNotice(undefined)
    const target = copyOf(key)
    const done = () => `${name} now uses the ${keyName(key)} key.`
    try {
      // A machine key the workspace has no copy of is copied first, or the notice says why not.
      if (!target) await setUpMachineKey(key, done, true)
      else {
        pickProviderKey(props.workspaceId, key.provider, target.credentialId)
        await setUpModels(target, done)
      }
    } finally {
      setBusy(false)
    }
  }

  /**
   * A key needs setup when the machine's own model list says a setup or replacement did not finish
   * (a saved key with no model connection, among others). While that list cannot be read (the Pi
   * host is not serving), a key whose setup failed on this device still does, after a reload too.
   */
  const needsSetup = (shown: ApiProviderKey) => {
    const key = copyOf(shown)
    if (!key) return false
    const inventory = settledData(models)
    if (!inventory || inventory.availability !== 'available')
      return providerSetupPending(props.workspaceId, key.credentialId)
    if (!inventory.canManage) return false
    const saved = settledData(defaults)?.defaults
    return (
      providerSetupNeeded(key, inventory.connections, saved) ||
      providerLeadMissing(key, inventory.connections, saved)
    )
  }

  /**
   * Removes a key. Only the key in use has model connections (a switch revokes the others'), so
   * only its removal disconnects them; the provider then moves onto another saved key, if any.
   */
  const removeKey = async (key: ApiProviderKey) => {
    const name = providerName(key.provider)
    const group = groups().find((entry) => entry.provider === key.provider)
    // A machine key is used here through its copy; with no copy this workspace never used it.
    const used =
      (!group || inUse(group).credentialId === key.credentialId) && copyOf(key) !== undefined
    const next = group?.keys.find((entry) => entry.credentialId !== key.credentialId)
    let inherited: ApiProviderKey | undefined
    changing = key.provider
    setBusy(true)
    setNotice(undefined)
    try {
      if (used)
        for (const connection of providerConnections(
          key.provider,
          settledData(models)?.connections ?? []
        ))
          await disconnect.mutateAsync({
            connectionRef: connection.connectionRef,
            expectedRevision: connection.revision,
            idempotencyKey: createClientRequestId(),
          })
      await revoke.mutateAsync({ credentialId: key.credentialId })
      markUnset(key.credentialId, false)
      markWorkspaceLeadChanged(props.workspaceId)
      // Workspaces give back their copy of a removed machine key; a removed copy is not copied again.
      const synced = await syncCopies()
      // A workspace key gone, the provider runs on this computer's key again, if it has one.
      if (used && !machine)
        inherited = synced?.changed.find(
          (entry) => entry.provider === key.provider && entry.status === 'active'
        )
      setNotice({
        tone: 'status',
        text:
          group && group.keys.length > 1
            ? `The ${keyName(key)} ${name} key was removed from this computer.`
            : machine
              ? `${name} removed from this computer and its workspaces.`
              : key.source === 'machine'
                ? `${name} removed from this workspace. Other workspaces keep this computer's key.`
                : `${name} removed from this computer.`,
      })
    } catch (error) {
      setNotice({ tone: 'alert', text: controlPlaneActionNotice(`Removing ${name}`, error) })
      void keys.refetch()
      setBusy(false)
      return
    }
    setBusy(false)
    if (used && next) await useKey(next)
    else if (inherited) await useKey(inherited)
  }

  // Pressing it again starts over: the host ends the sign-in left open in the browser, and that
  // one's outcome is no longer the person's.
  let signIns = 0
  const signIn = async (row: SignInRow) => {
    const service = props.connections
    if (!service) return
    const attempt = ++signIns
    setSigningIn(row.provider.harnessId)
    setNotice(undefined)
    try {
      const next = await service.signIn({ harnessId: row.provider.harnessId })
      if (attempt !== signIns) return
      setHarnesses(next.availableHarnesses)
      setNotice({ tone: 'status', text: `Signed in to ${row.provider.name}.` })
      // Signing in takes a while in the browser: only its own step closes, never a key being added.
      if (step() === 'sign-in') setStep(undefined)
    } catch {
      if (attempt !== signIns) return
      setNotice({
        tone: 'alert',
        text: `Signing in to ${row.provider.name} did not finish. Try again.`,
      })
    } finally {
      if (attempt === signIns) setSigningIn(undefined)
    }
  }

  const signedIn = () => signInRows(harnesses()).filter((row) => row.state === 'signed_in')
  /** The machine's sign-ins were read (or there is no machine to read them from). */
  const signInsLoaded = () => !props.connections || harnesses() !== undefined
  // A notice naming the lead's model is withdrawn once the lead moves to another model (Agent
  // models saves the default; the shared defaults query re-reads it here).
  createEffect(
    () => {
      const current = notice()
      return Boolean(
        current && !leadNoticeCurrent(current.leadModel, settledData(defaults)?.defaults)
      )
    },
    (withdrawn) => {
      if (withdrawn) setNotice(undefined)
    }
  )

  return (
    <>
      <SettingsSection
        title={sectionCopy.title}
        help={sectionCopy.help}
        action={
          <Show when={canManage() || props.connections}>
            <Button
              ref={(element) => (addProvider = element)}
              type="button"
              onClick={() => {
                setNotice(undefined)
                setStep('choose')
              }}
            >
              Add provider
            </Button>
          </Show>
        }
      >
        <For each={signedIn()}>
          {(row) => (
            <ProviderRow
              providerId={row.provider.harnessId === 'codex' ? 'openai' : 'anthropic'}
              name={row.provider.name}
              description={signedInUse(row.provider.harnessId)}
            >
              <Badge variant="success">Signed in</Badge>
            </ProviderRow>
          )}
        </For>
        <Show
          when={page()}
          fallback={
            <Show
              when={!keys.isPending}
              fallback={
                <div class="p-4">
                  <LoadingSkeleton label="Loading providers" count={2} />
                </div>
              }
            >
              <div
                data-slot="pi-host-row"
                class="flex flex-wrap items-center justify-between gap-3 p-4"
              >
                <EmptyDescription role="status">
                  {providerKeysLoadNotice(keys.error)}
                </EmptyDescription>
                <Show when={piHostStartable(keys.error)}>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    disabled={starting()}
                    onClick={() => void startHost()}
                  >
                    <Show when={starting()}>
                      <Spinner size="inline" label={false} />
                    </Show>
                    Start Pi host
                  </Button>
                </Show>
              </div>
            </Show>
          }
        >
          {/* By provider: a key changed elsewhere must not redraw the row a new key is typed in. */}
          <For each={groups()} keyed={(group) => group.provider}>
            {(group) => (
              <KeyRow
                busy={busy()}
                canManage={canManage()}
                connection={inUse(group())}
                keys={group().keys}
                needsSetup={needsSetup(inUse(group()))}
                onPick={(target) => void useKey(target)}
                onAddKey={(provider) => {
                  setNotice(undefined)
                  setAddFor(provider)
                  setStep('api-key')
                }}
                onRemove={(target) => void removeKey(target)}
                onReplace={replaceKey}
                onSetUp={(target) => void retrySetup(target)}
              />
            )}
          </For>
          <Show when={listed().length === 0 && signedIn().length === 0}>
            {/* The sign-ins load after the keys: "No provider yet" waits for both, so it never
                flashes before a signed-in provider (device check, Dec 18). */}
            <Show
              when={signInsLoaded()}
              fallback={
                <div class="p-4">
                  <LoadingSkeleton label="Loading providers" count={2} />
                </div>
              }
            >
              <EmptyDescription role="status">
                {props.besideRoam
                  ? 'No provider yet for chats that don’t use Pi Roam.'
                  : 'No provider yet. Add one to give your agents a model.'}
              </EmptyDescription>
            </Show>
          </Show>
        </Show>
      </SettingsSection>
      <AddProviderDialog
        step={step()}
        onStep={(next) => {
          if (next === undefined) setAddFor(undefined)
          // One may have been installed, or signed in to, in a terminal since this page opened.
          if (next === 'sign-in') readHarnesses()
          setStep(next)
        }}
        provider={addFor()}
        busy={busy()}
        canAddKey={canManage()}
        canSignIn={Boolean(props.connections)}
        keys={page()?.connections ?? []}
        signInRows={signInRows(harnesses())}
        signingIn={signingIn()}
        onSignIn={(row) => void signIn(row)}
        onAddKey={addKey}
      />
      <Show when={props.usageLimits}>
        {(service) => (
          <UsageLimitsPane
            service={service()}
            connectedElsewhere={usageConnectedElsewhere(harnesses(), listed())}
          />
        )}
      </Show>
    </>
  )
}

function AddProviderDialog(props: {
  step: Step | undefined
  onStep: (step: Step | undefined) => void
  busy: boolean
  canAddKey: boolean
  canSignIn: boolean
  keys: readonly ApiProviderKey[]
  signInRows: readonly SignInRow[]
  signingIn: string | undefined
  onSignIn: (row: SignInRow) => void
  /** The provider a provider row's Add key opened the dialog on. */
  provider?: string | undefined
  onAddKey: (provider: string, secret: string, name?: string) => Promise<boolean>
}) {
  const [provider, setProvider] = createSignal('')
  const [secret, setSecret] = createSignal('')
  const [keyLabel, setKeyLabel] = createSignal('')
  /** A provider that already has a key: the new one needs a name to be told apart. */
  const connected = () => connectedKeys(props.keys).some((key) => key.provider === provider())
  const choose = (next: string) => {
    setProvider(next)
    setKeyLabel(nextKeyName(props.keys, next))
  }
  // A provider row's Add key opens straight on that provider.
  createEffect(
    () => (props.step === 'api-key' ? props.provider : undefined),
    (opened) => {
      if (!opened) return
      choose(opened)
      setSecret('')
    }
  )
  const close = () => {
    setSecret('')
    props.onStep(undefined)
  }
  const openApiKey = () => {
    choose(firstOpenProvider(props.keys))
    setSecret('')
    props.onStep('api-key')
  }
  const keyUrl = () => apiKeyProvider(provider())?.keyUrl
  const providerChoices = createMemo(() => apiKeyProviderOptions(props.keys))
  return (
    <ModalDialog
      open={props.step !== undefined}
      onClose={close}
      // One column no wider than the dialog. The dialog is a grid whose implicit column grew to a
      // row's untruncated one-line text, which pushed each row's action past the dialog's edge.
      class="grid-cols-1"
      title={
        props.step === 'sign-in'
          ? 'Sign in'
          : props.step === 'api-key'
            ? 'Add an API key'
            : 'Add provider'
      }
      description={
        props.step === 'sign-in'
          ? 'Use your existing subscription.'
          : props.step === 'api-key'
            ? 'Paste a key. It stays on this computer.'
            : 'Choose how to connect.'
      }
    >
      <Switch>
        <Match when={props.step === 'choose'}>
          <div class="flex flex-col gap-3">
            <ChoiceItem
              icon={<LogIn class="size-5" aria-hidden="true" />}
              title="Sign in"
              text="For Claude Code and Codex sessions"
              action="Sign in"
              actionLabel="Sign in with a subscription"
              disabled={!props.canSignIn}
              onClick={() => props.onStep('sign-in')}
            />
            <ChoiceItem
              icon={<KeyRound class="size-5" aria-hidden="true" />}
              title="API key"
              text="Runs Octy. OpenAI, Anthropic, Gemini, OpenRouter and more"
              action="Add key"
              actionLabel="Add an API key"
              disabled={!props.canAddKey}
              onClick={openApiKey}
            />
          </div>
        </Match>
        <Match when={props.step === 'sign-in'}>
          <p role="status" class="sr-only">
            {props.signingIn ? 'Finish signing in in your browser.' : ''}
          </p>
          <ul class="flex flex-col divide-y divide-border rounded-xl border border-border">
            <For each={props.signInRows}>
              {(row) => (
                <li class="flex flex-wrap items-center justify-between gap-3 p-3">
                  <div class="flex min-w-0 flex-auto items-baseline gap-2">
                    <span class="max-w-full shrink-0 truncate text-sm font-medium">
                      {row.provider.name}
                    </span>
                    <span class="min-w-0 flex-1 truncate text-xs text-muted-foreground contain-inline-size">
                      {props.signingIn === row.provider.harnessId
                        ? 'Finish signing in in your browser.'
                        : row.state === 'signed_in' || row.state === 'not_installed'
                          ? signInStatusText(row)
                          : row.provider.plan}
                    </span>
                  </div>
                  <Show
                    when={row.state !== 'signed_in' && row.state !== 'not_installed'}
                    fallback={
                      <Show when={row.state === 'signed_in'}>
                        <Badge variant="success">Signed in</Badge>
                      </Show>
                    }
                  >
                    <Button
                      type="button"
                      size="sm"
                      aria-label={`Sign in to ${row.provider.name}`}
                      onClick={() => props.onSignIn(row)}
                    >
                      <Show when={props.signingIn === row.provider.harnessId}>
                        <Spinner size="inline" label={false} />
                      </Show>
                      Sign in
                    </Button>
                  </Show>
                </li>
              )}
            </For>
          </ul>
          <div class="mt-4 flex justify-start">
            <Button type="button" variant="ghost" onClick={() => props.onStep('choose')}>
              Back
            </Button>
          </div>
        </Match>
        <Match when={props.step === 'api-key'}>
          <form
            aria-label="Add an API key"
            autocomplete="off"
            class="flex flex-col gap-4"
            onSubmit={(event) => {
              event.preventDefault()
              const value = secret()
              const form = event.currentTarget
              void props
                .onAddKey(provider(), value, connected() ? keyLabel().trim() : undefined)
                .then((added) => {
                  // The dialog was closed, or moved on, meanwhile: what it shows now is not this key.
                  if (!form.isConnected) return
                  setSecret('')
                  if (added) props.onStep(undefined)
                })
            }}
          >
            <div class="flex flex-col gap-2">
              <Label for="provider-picker">Provider</Label>
              {/* A searchable picker: the provider list is long enough that people
                  look for a name rather than scan it. */}
              <Combobox
                options={providerChoices()}
                optionValue="value"
                optionTextValue="label"
                optionLabel="label"
                value={providerChoices().find((choice) => choice.value === provider()) ?? null}
                onChange={(option) => option && choose(option.value)}
                itemComponent={(itemProps) => (
                  <ComboboxItem item={itemProps.item}>{itemProps.item.rawValue.label}</ComboboxItem>
                )}
              >
                <ComboboxControl class="w-full">
                  <ComboboxInput id="provider-picker" placeholder="Search providers" />
                  <ComboboxTrigger aria-label="Show providers" />
                </ComboboxControl>
                <ComboboxContent />
              </Combobox>
            </div>
            <Show when={connected()}>
              <div class="flex flex-col gap-2">
                <Label for="provider-key-name">Name</Label>
                <Input
                  id="provider-key-name"
                  spellcheck={false}
                  maxlength={40}
                  value={keyLabel()}
                  onInput={(event) => setKeyLabel(event.currentTarget.value)}
                />
              </div>
            </Show>
            <div class="flex flex-col gap-2">
              <div class="flex items-center justify-between gap-2">
                <Label for="provider-key">API key</Label>
                <Show when={keyUrl()}>
                  {(url) => (
                    <a
                      class="text-sm text-muted-foreground underline underline-offset-4"
                      href={url()}
                      target="_blank"
                      rel="noreferrer noopener"
                    >
                      Get a key
                    </a>
                  )}
                </Show>
              </div>
              <Input
                id="provider-key"
                ref={focusWithAttentionOnMount}
                type="password"
                autocomplete="new-password"
                spellcheck={false}
                maxlength={65_536}
                value={secret()}
                onInput={(event) => setSecret(event.currentTarget.value)}
              />
            </div>
            <div class="flex items-center justify-between gap-2">
              <Button type="button" variant="ghost" onClick={() => props.onStep('choose')}>
                Back
              </Button>
              <Button type="submit" disabled={props.busy || provider() === ''}>
                <Show when={props.busy}>
                  <Spinner size="inline" label={false} />
                </Show>
                Connect
              </Button>
            </div>
          </form>
        </Match>
      </Switch>
    </ModalDialog>
  )
}

function ChoiceItem(props: {
  icon: ReturnType<typeof LogIn>
  title: string
  text: string
  action: string
  actionLabel: string
  disabled: boolean
  onClick: () => void
}) {
  return (
    <Item
      variant="outline"
      media={props.icon}
      trailing={
        <Button
          type="button"
          size="sm"
          aria-label={props.actionLabel}
          disabled={props.disabled}
          onClick={() => props.onClick()}
        >
          {props.action}
        </Button>
      }
    >
      <ItemTitle>
        <span class="flex min-w-0 items-baseline gap-2">
          {/* The text truncates first; the title keeps its line until even it cannot fit. The
              action never shrinks (Item's trailing slot). */}
          <span class="max-w-full shrink-0 truncate">{props.title}</span>
          <span class="min-w-0 truncate text-xs font-normal text-muted-foreground">
            {props.text}
          </span>
        </span>
      </ItemTitle>
    </Item>
  )
}

function KeyRow(props: {
  busy: boolean
  canManage: boolean
  /** The key the provider uses. */
  connection: ApiProviderKey
  /** Every saved key of the provider, the one in use among them. */
  keys: readonly ApiProviderKey[]
  needsSetup: boolean
  onPick: (key: ApiProviderKey) => void
  onAddKey: (provider: string) => void
  onRemove: (connection: ApiProviderKey) => void
  onReplace: (connection: ApiProviderKey, secret: string) => Promise<boolean>
  onSetUp: (connection: ApiProviderKey) => void
}) {
  // The key each was opened on: when another key takes its place, neither acts on that one.
  const [replacing, setReplacing] = createSignal<string>()
  const [removing, setRemoving] = createSignal<string>()
  const [secret, setSecret] = createSignal('')
  const name = () => providerName(props.connection.provider)
  const removeTitle = () =>
    props.keys.length > 1
      ? `Remove the ${keyName(props.connection)} ${name()} key?`
      : `Remove ${name()}?`
  const canChange = () => props.canManage && canChangeConnection(props.connection)
  let menu: HTMLElement | undefined
  let form: HTMLFormElement | undefined
  const finish = () => {
    const focused = form?.contains(document.activeElement)
    setSecret('')
    setReplacing(undefined)
    flush()
    // Left alone, focus falls to the whole Settings window with the field.
    if (focused) menu?.focus()
  }
  return (
    <>
      <ProviderRow
        providerId={props.connection.provider}
        name={name()}
        description={
          props.needsSetup
            ? `${connectionDetail(props.connection)} · Models not set up`
            : connectionDetail(props.connection)
        }
      >
        <div class="flex flex-wrap items-center justify-end gap-2">
          <Badge variant={connectionStatusTone(props.connection)}>
            {connectionStatusLabel(props.connection)}
          </Badge>
          <Show when={props.connection.source === 'machine'}>
            <Badge variant="secondary">From this computer</Badge>
          </Show>
          <Show when={props.keys.length > 1}>
            <NativeSelect
              aria-label={`Key for ${name()}`}
              value={props.connection.credentialId}
              disabled={props.busy || !props.canManage}
              options={props.keys.map((key) => ({ value: key.credentialId, label: keyName(key) }))}
              onChange={(event) => {
                const picked = props.keys.find(
                  (key) => key.credentialId === event.currentTarget.value
                )
                // The list shows the key in use, which only a pick that went through changes.
                event.currentTarget.value = props.connection.credentialId
                if (picked && picked.credentialId !== props.connection.credentialId)
                  props.onPick(picked)
              }}
            />
          </Show>
          <Show when={canChange() && props.needsSetup}>
            <Button
              type="button"
              size="sm"
              aria-label={`Set up ${name()} models`}
              data-provider-setup={props.connection.credentialId}
              disabled={props.busy}
              onClick={() => props.onSetUp(props.connection)}
            >
              Set up models
            </Button>
          </Show>
          {/* A provider may hold several keys (the picker above chooses the one in use), so the
              key actions sit in one menu: Replace changes the key in use, Add another key keeps it
              and saves one more beside it. */}
          <Show when={props.canManage}>
            <DropdownMenu placement="bottom-end" gutter={4}>
              <DropdownMenuTrigger
                ref={(element: HTMLElement) => {
                  menu = element
                }}
                as={ActionButton}
                type="button"
                size="icon-sm"
                variant="ghost"
                tooltip="Key actions"
                aria-label={`${name()} key actions`}
                data-provider-key-actions={props.connection.credentialId}
                disabled={props.busy}
              >
                <Ellipsis aria-hidden="true" />
              </DropdownMenuTrigger>
              <DropdownMenuContent hideArrow class="min-w-48">
                <Show when={canChange()}>
                  <DropdownMenuItem
                    onSelectAfterClose={() => {
                      setSecret('')
                      setReplacing(props.connection.credentialId)
                    }}
                  >
                    <KeyRound aria-hidden="true" />
                    Replace key
                  </DropdownMenuItem>
                </Show>
                <DropdownMenuItem
                  onSelectAfterClose={() => props.onAddKey(props.connection.provider)}
                >
                  <Plus aria-hidden="true" />
                  Add another key
                </DropdownMenuItem>
                <Show when={canChange()}>
                  <DropdownMenuSeparator />
                  <DropdownMenuItem
                    variant="destructive"
                    onSelectAfterClose={() => setRemoving(props.connection.credentialId)}
                  >
                    <Trash2 aria-hidden="true" />
                    {props.keys.length > 1 ? 'Remove key' : 'Remove'}
                  </DropdownMenuItem>
                </Show>
              </DropdownMenuContent>
            </DropdownMenu>
            <AlertDialog
              open={removing() === props.connection.credentialId}
              onOpenChange={(open) => !open && setRemoving(undefined)}
            >
              <AlertDialogContent>
                <AlertDialogHeader>
                  <AlertDialogTitle>
                    <span class="line-clamp-1 leading-tight break-all" title={removeTitle()}>
                      {removeTitle()}
                    </span>
                  </AlertDialogTitle>
                  <AlertDialogDescription>
                    {props.connection.source === 'machine'
                      ? 'Removes it from this workspace. This computer keeps the key.'
                      : 'Deletes the key from this computer.'}
                  </AlertDialogDescription>
                </AlertDialogHeader>
                <AlertDialogFooter>
                  <AlertDialogCancel as={Button} type="button" variant="outline">
                    Keep
                  </AlertDialogCancel>
                  <AlertDialogAction
                    as={Button}
                    type="button"
                    variant="destructive"
                    onClick={() => props.onRemove(props.connection)}
                  >
                    Remove
                  </AlertDialogAction>
                </AlertDialogFooter>
              </AlertDialogContent>
            </AlertDialog>
          </Show>
        </div>
      </ProviderRow>
      <Show when={replacing() === props.connection.credentialId}>
        <form
          ref={(element) => {
            form = element
          }}
          aria-label={`Replace the ${name()} key`}
          autocomplete="off"
          onSubmit={(event) => {
            event.preventDefault()
            void props.onReplace(props.connection, secret()).then((done) => {
              setSecret('')
              if (done) finish()
            })
          }}
        >
          <SettingsRow orientation="vertical" label={`New ${name()} key`}>
            <div class="flex flex-wrap items-center gap-2">
              <Input
                ref={focusWithAttentionOnMount}
                class="min-w-48 flex-1"
                type="password"
                aria-label={`New ${name()} key`}
                autocomplete="new-password"
                spellcheck={false}
                maxlength={65_536}
                value={secret()}
                onInput={(event) => setSecret(event.currentTarget.value)}
              />
              <Button type="submit" disabled={props.busy}>
                Replace
              </Button>
              <Button type="button" variant="ghost" onClick={finish}>
                Cancel
              </Button>
            </div>
          </SettingsRow>
        </form>
      </Show>
    </>
  )
}

/** One provider: its company mark, name and detail, with the row's controls at the end. */
function ProviderRow(props: {
  providerId: string
  name: string
  description: string
  children: JSX.Element
}) {
  return (
    <div
      data-slot="provider-row"
      data-provider={props.providerId}
      class="flex flex-wrap items-center justify-between gap-x-4 gap-y-3 p-4"
    >
      <div class="flex min-w-0 flex-auto items-center gap-3">
        <span class="inline-flex size-8 shrink-0 items-center justify-center rounded-lg border border-border bg-muted text-foreground">
          <ProviderMark providerId={props.providerId} name={props.name} class="size-4" />
        </span>
        <div class="flex min-w-0 flex-auto flex-col gap-0.5">
          <span class="truncate text-sm font-medium">{props.name}</span>
          <span class="truncate text-sm text-muted-foreground contain-inline-size">
            {props.description}
          </span>
        </div>
      </div>
      <div class="ms-auto flex min-w-0 max-w-full flex-wrap items-center justify-end gap-2">
        {props.children}
      </div>
    </div>
  )
}
