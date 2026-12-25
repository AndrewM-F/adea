// Settings › Machines › Providers while chats run on Roam: the person's own keys and sign-ins in
// Roam's store on this computer. A key is typed here once and never read back. One that ADEA keeps
// already is copied only when the person asks, one at a time, and stays where it was too.
import { notifyError, notifySuccess } from '@adea-ai/app-ui/lib/notify'
import { RoamError, type RoamConnection } from '@adea-ai/types/roam/core'
import type { RoamHostAction, RoamHostStatus } from '@adea-ai/types/roam/host'
import type { RoamProvider, RoamProviderOps, RoamSavedKey } from '@adea-ai/types/roam/providers'
import { ActionButton } from '@adea-ai/ui/components/composites/action-button'
import type { RoamSpendOps } from '@adea-ai/types/roam/spend'
import { SettingsRow, SettingsSection } from '@adea-ai/ui/components/composites/settings'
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
import { Button } from '@adea-ai/ui/components/ui/button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@adea-ai/ui/components/ui/dropdown-menu'
import { EmptyDescription } from '@adea-ai/ui/components/ui/empty'
import { Spinner } from '@adea-ai/ui/components/ui/spinner'
import { StatusChip, type StatusTone } from '@adea-ai/ui/components/ui/status-chip'
import { providerName } from '@adea-ai/types/model-providers'
import { Ellipsis, KeyRound, Trash2 } from '@lucide/solid'
import { createEffect, createSignal, For, Show } from 'solid-js'

import { openLeadTurnSpendSettings } from '../lead-turn-spend-toast'
import { keyName } from '../providers-model'
import { keepFocus } from './keep-place'
import { RoamProviderDialog, type RoamProviderTarget } from './provider-dialog'
import { roamProviderErrorText, VAULT_PROBLEM, vaultProblemText } from './provider-words'
import { RoamLoading } from './roam-loading'
import { followRoamOp } from './session-follow'
import { SPEND_CAP, spendBlocked } from './session-words'
import { isRoamOff } from './setup-state'
import { hasUsableRoamKey } from './usable-key'

function stateOf(provider: RoamProvider): { tone: StatusTone; label: string } {
  if (provider.unreadable) return { tone: 'warning', label: 'Can’t be read' }
  if (provider.signInAgain && provider.method === 'oauth')
    return { tone: 'warning', label: 'Sign in again' }
  if (provider.signInAgain || !provider.set) return { tone: 'warning', label: 'Needs a key' }
  return { tone: 'success', label: provider.method === 'oauth' ? 'Signed in' : 'Connected' }
}

function aboutOf(provider: RoamProvider): string {
  if (provider.configFile) return 'Set in a config file on this computer.'
  return provider.method === 'oauth' ? 'Your subscription' : 'Your API key'
}

function savedText({ type, connectorRef }: RoamSavedKey): string {
  const name = keyName({ provider: type, connectorRef })
  const which = name === 'Main' ? 'Saved in ADEA' : `Saved in ADEA as ${name}`
  return `${which}. Copy it to use it in your Pi Roam chats too.`
}

/** Another device has no say over the keys on this computer, and Roam may be off. */
const notHere = (ended: RoamError | true | undefined) =>
  isRoamOff(ended) || (ended instanceof RoamError && ended.reason === 'this_computer_only')

export function RoamProviderSettings(props: {
  connection: RoamConnection<RoamProviderOps & RoamSpendOps>
  /** This computer's Pi Roam, to say so when it didn't start. */
  host?: (action: RoamHostAction) => Promise<RoamHostStatus>
}) {
  const spend = followRoamOp<RoamSpendOps, 'spend.watch'>(
    () => props.connection,
    'spend.watch',
    () => ({})
  )
  /** Roam hides providers at the cap, so one that is missing may well be connected. */
  const capped = () => spend.value()?.state === 'reached'
  const list = followRoamOp<RoamProviderOps, 'providers.watch'>(
    () => props.connection,
    'providers.watch',
    () => ({})
  )
  const [saved, setSaved] = createSignal<readonly RoamSavedKey[]>([])
  /** What Roam calls each provider: the list and the picker show those names too. */
  const [names, setNames] = createSignal<ReadonlyMap<string, string>>(new Map())
  const nameOf = (type: string) => names().get(type) ?? providerName(type)
  const [target, setTarget] = createSignal<RoamProviderTarget>()
  const [removing, setRemoving] = createSignal<RoamProvider>()
  const [busy, setBusy] = createSignal<string>()

  // Without them the section still works: they are an offer beside it.
  createEffect(
    () => props.connection,
    (connection) => {
      const asked = new AbortController()
      Promise.all([
        connection.call('providers.saved', {}, { signal: asked.signal }),
        connection.call('providers.choices', {}, { signal: asked.signal }).catch(() => []),
      ])
        .then(([keys, choices]) => {
          if (asked.signal.aborted) return
          setNames(new Map(choices.map(({ type, name }) => [type, name])))
          setSaved(keys)
        })
        .catch(() => {})
      return () => asked.abort()
    }
  )
  /** Saved keys of providers that Roam has no key for yet. */
  const offered = () => {
    const present = new Set(list.value()?.providers.map(({ type }) => type))
    return list.value() && !capped() ? saved().filter(({ type }) => !present.has(type)) : []
  }

  // Not the signal: a second press can come before it has settled.
  let running = false
  const run = async (id: string, failed: string, done: string, action: () => Promise<unknown>) => {
    if (running) return
    running = true
    setBusy(id)
    try {
      await action()
      notifySuccess(done)
    } catch (error) {
      notifyError(failed, { description: roamProviderErrorText(error) })
    } finally {
      running = false
      setBusy(undefined)
    }
  }
  const copy = (key: RoamSavedKey) => {
    const name = nameOf(key.type)
    return run(key.credentialId, `The ${name} key was not copied`, `${name} connected.`, () =>
      props.connection.call('providers.copyKey', { credentialId: key.credentialId })
    )
  }
  const remove = ({ provider, name }: RoamProvider) =>
    run(provider, `${name} was not removed`, `${name} removed.`, () =>
      props.connection.call('providers.remove', { provider })
    )

  return (
    <Show when={!notHere(list.ended())}>
      <SettingsSection
        ref={keepFocus}
        title="Providers for Pi Roam"
        help="Your chats use these. Keys and sign-ins stay on this computer, and your other devices can’t see or change them."
        action={
          <Show when={list.value()}>
            <Button type="button" onClick={() => setTarget({})}>
              Connect provider
            </Button>
          </Show>
        }
      >
        <Show
          when={!list.ended()}
          fallback={
            <SettingsRow label="Providers could not be read">
              <Button type="button" variant="outline" size="sm" onClick={() => list.retry()}>
                Try again
              </Button>
            </SettingsRow>
          }
        >
          <Show
            when={list.value()}
            fallback={
              <div class="p-4">
                <RoamLoading label="Loading providers" count={2} host={props.host} />
              </div>
            }
          >
            {(current) => (
              <>
                <Show when={current().vault}>
                  {(vault) => (
                    <SettingsRow
                      label={VAULT_PROBLEM}
                      description={vaultProblemText(vault())}
                      class="wrap-anywhere"
                      data-roam-vault={vault().problem}
                    />
                  )}
                </Show>
                <For each={current().providers} keyed={({ provider }) => provider}>
                  {(provider) => (
                    <SettingsRow
                      label={provider().name}
                      description={aboutOf(provider())}
                      data-roam-provider={provider().type}
                    >
                      <span class="flex items-center justify-end gap-2">
                        <StatusChip {...stateOf(provider())} />
                        <Show when={provider().can.replace || provider().can.remove}>
                          <DropdownMenu placement="bottom-end" gutter={4}>
                            <DropdownMenuTrigger
                              as={ActionButton}
                              type="button"
                              variant="ghost"
                              size="icon-sm"
                              tooltip="More"
                              aria-label={`More for ${provider().name}`}
                              disabled={busy() !== undefined}
                            >
                              <Ellipsis aria-hidden="true" />
                            </DropdownMenuTrigger>
                            <DropdownMenuContent hideArrow class="w-48">
                              <Show when={provider().can.replace}>
                                <DropdownMenuItem
                                  onSelectAfterClose={() =>
                                    setTarget({
                                      type: provider().type,
                                      replace: provider().provider,
                                      signIn: provider().method === 'oauth',
                                    })
                                  }
                                >
                                  <KeyRound aria-hidden="true" />
                                  {provider().method === 'oauth' ? 'Sign in again' : 'Replace key'}
                                </DropdownMenuItem>
                              </Show>
                              <Show when={provider().can.remove}>
                                <DropdownMenuSeparator />
                                <DropdownMenuItem
                                  variant="destructive"
                                  onSelectAfterClose={() => setRemoving(provider())}
                                >
                                  <Trash2 aria-hidden="true" />
                                  Remove
                                </DropdownMenuItem>
                              </Show>
                            </DropdownMenuContent>
                          </DropdownMenu>
                        </Show>
                      </span>
                    </SettingsRow>
                  )}
                </For>
                <For each={offered()} keyed={({ credentialId }) => credentialId}>
                  {(key) => (
                    <SettingsRow
                      label={nameOf(key().type)}
                      description={savedText(key())}
                      data-roam-saved-key={key().type}
                    >
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        aria-label={`Copy the ${nameOf(key().type)} key`}
                        disabled={busy() !== undefined}
                        onClick={() => void copy(key())}
                      >
                        <Show when={busy() === key().credentialId}>
                          <Spinner size="inline" label={false} />
                        </Show>
                        Copy key
                      </Button>
                    </SettingsRow>
                  )}
                </For>
                <Show when={capped()}>
                  <SettingsRow
                    label={SPEND_CAP.reached}
                    description={spendBlocked(spend.value())}
                    data-roam-spend-cap=""
                  >
                    <Button type="button" size="sm" onClick={openLeadTurnSpendSettings}>
                      {SPEND_CAP.raise}
                    </Button>
                  </SettingsRow>
                </Show>
                <Show
                  when={!capped() && !current().vault && !hasUsableRoamKey(current().providers)}
                >
                  <EmptyDescription class="m-4">
                    Your chats keep running without Pi Roam until you connect a provider here.
                    {saved().length > 0 ? ' If a key has no Copy button, enter it again.' : ''}
                  </EmptyDescription>
                </Show>
              </>
            )}
          </Show>
        </Show>
      </SettingsSection>
      <Show when={target()} keyed>
        {(to) => (
          <RoamProviderDialog
            connection={props.connection}
            target={to}
            present={list.value()?.providers ?? []}
            onClose={() => setTarget(undefined)}
          />
        )}
      </Show>
      <AlertDialog
        open={removing() !== undefined}
        onOpenChange={(open) => !open && setRemoving(undefined)}
      >
        <Show when={removing()}>
          {(provider) => (
            <AlertDialogContent>
              <AlertDialogHeader>
                <AlertDialogTitle class="min-w-0">
                  <span class="block truncate leading-tight" title={`Remove ${provider().name}?`}>
                    {`Remove ${provider().name}?`}
                  </span>
                </AlertDialogTitle>
                <AlertDialogDescription>
                  Your Pi Roam chats can’t use its models any more. Keys saved elsewhere in ADEA
                  stay.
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
                  onClick={() => void remove(provider())}
                >
                  Remove
                </AlertDialogAction>
              </AlertDialogFooter>
            </AlertDialogContent>
          )}
        </Show>
      </AlertDialog>
    </Show>
  )
}
