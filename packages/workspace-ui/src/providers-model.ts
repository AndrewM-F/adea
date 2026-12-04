// Pure view model for Workspace settings › Providers.
//
// Two ways in, and nothing to type but a key: sign in with a subscription (the harness's own CLI
// sign-in, which Adea runs) or paste an API key for a provider picked from the catalog. A new key
// is registered as a model connection at once, and the first provider also becomes the lead's
// model, so nobody visits Agent models just to make a key usable.
import type { ApiProviderKey } from '@adea-ai/api-client'
import type {
  ApiModelChoice,
  ApiModelConnection,
  ApiWorkspaceModelDefaults,
} from '@adea-ai/api-client/model-connections'
import type { ConnectableHarness } from '@adea-ai/types/dev-runtime'
import {
  SIGN_IN_PROVIDERS,
  apiKeyProvider,
  apiKeyProvidersInOrder,
  providerName,
  type SignInProvider,
} from '@adea-ai/types/model-providers'

import { projectModelReadiness } from './lead-model-state'

export type ProviderOption = Readonly<{ value: string; label: string; disabled?: boolean }>

/**
 * Every catalog provider, popular ones first. A provider already connected can take another key
 * (a work key beside a personal one), so it stays offered and says it is connected.
 */
export function apiKeyProviderOptions(keys: readonly ApiProviderKey[]): ProviderOption[] {
  const connected = new Set(
    keys.filter((key) => key.status !== 'revoked').map((key) => key.provider)
  )
  return apiKeyProvidersInOrder().map((provider) => ({
    value: provider.id,
    label: connected.has(provider.id) ? `${provider.name} (connected)` : provider.name,
  }))
}

/** The first provider that is not connected yet: what the picker starts on. */
export function firstOpenProvider(keys: readonly ApiProviderKey[]): string {
  const connected = new Set(connectedKeys(keys).map((key) => key.provider))
  const options = apiKeyProviderOptions(keys)
  return (options.find((option) => !connected.has(option.value)) ?? options[0])?.value ?? ''
}

/** A key's name: what its connector reference adds after the provider, or "Main" for the first. */
export function keyName(key: Pick<ApiProviderKey, 'connectorRef' | 'provider'>): string {
  const prefix = `connector:${key.provider}:`
  return key.connectorRef.startsWith(prefix) ? key.connectorRef.slice(prefix.length) : 'Main'
}

/** The name a further key of `provider` is offered: `key-2`, `key-3`, … whichever is free. */
export function nextKeyName(keys: readonly ApiProviderKey[], provider: string): string {
  const taken = new Set(
    connectedKeys(keys)
      .filter((key) => key.provider === provider)
      .map((key) => keyName(key).toLowerCase())
  )
  let index = 2
  while (taken.has(`key-${index}`)) index += 1
  return `key-${index}`
}

/** Whether `name` can name a further key: a short slug no key of the provider uses yet. */
export function keyNameProblem(
  keys: readonly ApiProviderKey[],
  provider: string,
  name: string
): string | undefined {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,39}$/.test(name))
    return 'Name the key with letters, numbers, dots or dashes.'
  const taken = connectedKeys(keys).some(
    (key) => key.provider === provider && keyName(key).toLowerCase() === name.toLowerCase()
  )
  return taken ? 'Another key already has that name.' : undefined
}

/** The saved keys of one provider. */
export type ProviderKeyGroup = Readonly<{ provider: string; keys: readonly ApiProviderKey[] }>

/** The listed keys, one group per provider, in the listing's order. */
export function providerKeyGroups(keys: readonly ApiProviderKey[]): ProviderKeyGroup[] {
  const groups = new Map<string, ApiProviderKey[]>()
  for (const key of connectedKeys(keys)) {
    const group = groups.get(key.provider)
    if (group) group.push(key)
    else groups.set(key.provider, [key])
  }
  return [...groups].map(([provider, own]) => ({ provider, keys: own }))
}

/** The key a provider uses: the picked one while it is still saved, else the newest. */
export function keyInUse(group: ProviderKeyGroup, picked: string | null): ApiProviderKey {
  return (
    group.keys.find((key) => key.credentialId === picked) ??
    group.keys.toSorted((left, right) => right.createdAt.localeCompare(left.createdAt))[0]!
  )
}

/** The keys to list: everything the machine's vault still holds. */
export function connectedKeys(keys: readonly ApiProviderKey[]): ApiProviderKey[] {
  return keys
    .filter((key) => key.status !== 'revoked')
    .toSorted((left, right) =>
      providerName(left.provider).localeCompare(providerName(right.provider), 'en')
    )
}

export type SignInRow = Readonly<{
  provider: SignInProvider
  /** What the row says and offers. */
  state: 'signed_in' | 'sign_in' | 'expired' | 'not_installed'
}>

/** One row per subscription sign-in, from the harnesses discovery found on this machine. */
export function signInRows(harnesses: readonly ConnectableHarness[] | undefined): SignInRow[] {
  return SIGN_IN_PROVIDERS.map((provider) => {
    const harness = harnesses?.find((entry) => entry.harnessId === provider.harnessId)
    if (!harness) return { provider, state: 'not_installed' }
    if (harness.auth === 'ready') return { provider, state: 'signed_in' }
    if (harness.auth === 'expired') return { provider, state: 'expired' }
    return { provider, state: 'sign_in' }
  })
}

export function signInStatusText(row: SignInRow): string {
  switch (row.state) {
    case 'signed_in':
      return 'Signed in'
    case 'expired':
      return 'Sign-in expired'
    case 'not_installed':
      return row.provider.harnessId === 'claude-code'
        ? 'Install Claude Code to sign in'
        : 'Install Codex to sign in'
    default:
      return 'Not signed in'
  }
}

/**
 * The model the lead starts on after a provider is added: the catalog's recommendation when the
 * provider reports it ready, else the provider's one ready model. Undefined when none is ready, or
 * when several are and none is recommended: the person chooses then.
 */
export function startingModel(
  provider: string,
  connections: readonly ApiModelConnection[]
): ApiModelChoice | undefined {
  const own = connections.filter(
    (connection) => connection.provider === provider && connection.status === 'active'
  )
  const ready = own.flatMap((connection) =>
    connection.models
      .filter((model) => projectModelReadiness(model.readiness).ready)
      .map((model) => ({
        connectionRef: connection.connectionRef,
        providerModel: model.providerModel,
      }))
  )
  const recommended = apiKeyProvider(provider)?.recommendedModel
  // With none recommended the lead still starts on a ready model: a workspace left without a lead
  // model refused every Octy message ("Nothing ran") until the person found Agent models. The
  // person can change it there or per message in the composer.
  return ready.find((choice) => choice.providerModel === recommended) ?? ready[0]
}

/** True when the workspace has no lead model yet, so the new provider should become it. */
export function needsLeadModel(defaults: ApiWorkspaceModelDefaults | null | undefined): boolean {
  return !defaults?.lead
}

/** Active model connections of one provider, newest last. */
export function providerConnections(
  provider: string,
  connections: readonly ApiModelConnection[]
): ApiModelConnection[] {
  return connections.filter(
    (connection) => connection.provider === provider && connection.status === 'active'
  )
}

/**
 * Whether a notice that announced the lead's model ("The lead now uses X.") still holds. A notice
 * naming no model always holds. Until the defaults are read it holds; once read, it holds only
 * while the saved lead default is that model.
 */
export function leadNoticeCurrent(
  announced: string | undefined,
  defaults: ApiWorkspaceModelDefaults | null | undefined
): boolean {
  if (announced === undefined || defaults === undefined) return true
  return defaults?.lead?.providerModel === announced
}
