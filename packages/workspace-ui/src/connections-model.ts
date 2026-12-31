// Pure view model for Workspace settings › Connections (ADR 0012).
//
// Every row is derived from the authoritative snapshot the desktop runtime
// serves (bindings, reusable account profiles, vault credential references —
// ids and labels only). Nothing here invents a binding: an absent binding is
// the device default, and the copy says so.
import type {
  CredentialRef,
  HarnessAccountFamily,
  HarnessUpdatePlan,
} from '@adea-ai/types/dev-runtime'
import { isNewerHarnessVersion } from '@adea-ai/types/machine-harness'

import type { WorkspaceConnectionsSnapshot } from './platform'

/** The select value meaning "no workspace binding — use the device default". */
export const DEVICE_DEFAULT_VALUE = ''
const DEVICE_DEFAULT_LABEL = 'Use computer default'

/** Git hosts every workspace offers even before a credential exists. */
const DEFAULT_GIT_HOSTS = ['github.com', 'gitlab.com', 'bitbucket.org'] as const
const DEFAULT_GIT_HOST_SET: ReadonlySet<string> = new Set(DEFAULT_GIT_HOSTS)
/** Provider API hosts belong to harness accounts, never to git hosting. */
const PROVIDER_HOSTS: ReadonlySet<string> = new Set(['api.anthropic.com', 'api.openai.com'])

type ConnectionOption = Readonly<{ value: string; label: string; disabled?: boolean }>

export type GitHostingRow = Readonly<{
  host: string
  value: string
  options: readonly ConnectionOption[]
}>

export type HarnessAccountRow = Readonly<{
  /** Any installed family. Only an `accountFamily` row can be bound to an account. */
  harnessId: string
  /** Set when this harness takes a workspace account; a harness that signs in by itself has none. */
  accountFamily?: HarnessAccountFamily
  displayName: string
  value: string
  options: readonly ConnectionOption[]
  /** Vault references an "Add account…" profile may name for this harness. */
  accountCredentials: readonly ConnectionOption[]
  /** The installed version, when the harness reported one. */
  version?: string
  /** The newest published version, once it has been checked. */
  latestVersion?: string
  /** How this install is updated; absent when no command is known for it. */
  update?: HarnessUpdatePlan
  /** `true` when a newer version is published, `false` when current, undefined when unknown. */
  outdated?: boolean
}>

// One comparison for Settings › Machines › Harnesses on this computer and on others (#332).
export { isNewerHarnessVersion }

function usable(ref: CredentialRef): boolean {
  return ref.state === 'ready' && ref.kind !== 'ssh_key'
}

export function gitHostingRows(snapshot: WorkspaceConnectionsSnapshot): GitHostingRow[] {
  const { connections, credentialRefs } = snapshot
  const accountHosts = new Set<string>()
  for (const harness of connections.availableHarnesses) {
    for (const host of harness.accountHosts) accountHosts.add(host)
  }
  const extraHosts = new Set<string>()
  const bindingsByHost = new Map<string, (typeof connections.gitHosting)[number]>()
  for (const binding of connections.gitHosting) {
    if (!bindingsByHost.has(binding.host)) bindingsByHost.set(binding.host, binding)
    if (!DEFAULT_GIT_HOST_SET.has(binding.host)) extraHosts.add(binding.host)
  }
  const refsById = new Map<string, (typeof credentialRefs)[number]>()
  const usableRefsByHost = new Map<string, Array<(typeof credentialRefs)[number]>>()
  for (const ref of credentialRefs) {
    if (!refsById.has(ref.id)) refsById.set(ref.id, ref)
    const host = ref.host.toLowerCase()
    if (ref.kind !== 'ssh_key' && !PROVIDER_HOSTS.has(host) && !accountHosts.has(host)) {
      if (!DEFAULT_GIT_HOST_SET.has(host)) extraHosts.add(host)
    }
    if (!usable(ref)) continue
    let list = usableRefsByHost.get(host)
    if (!list) {
      list = []
      usableRefsByHost.set(host, list)
    }
    list.push(ref)
  }
  // The hosts every workspace offers come first, in their own order; the rest follow by name.
  const ordered = [...DEFAULT_GIT_HOSTS, ...[...extraHosts].toSorted()]
  const rows: GitHostingRow[] = []
  for (const host of ordered) {
    const bound = bindingsByHost.get(host)
    const boundId = bound?.credentialRefId
    const options: ConnectionOption[] = [
      { value: DEVICE_DEFAULT_VALUE, label: DEVICE_DEFAULT_LABEL },
    ]
    let includesBound = boundId === DEVICE_DEFAULT_VALUE
    for (const ref of usableRefsByHost.get(host) ?? []) {
      options.push({ value: ref.id, label: ref.label })
      if (ref.id === boundId) includesBound = true
    }
    // The bound value is always present as an option, so a binding to a reference
    // that became unusable renders truthfully instead of vanishing.
    if (boundId !== undefined && !includesBound) {
      const ref = refsById.get(boundId)
      options.push({
        value: boundId,
        label: ref ? `${ref.label} (${ref.state})` : 'Unavailable credential',
        disabled: true,
      })
    }
    rows.push({
      host,
      value: boundId ?? DEVICE_DEFAULT_VALUE,
      options,
    })
  }
  return rows
}

export function harnessAccountRows(snapshot: WorkspaceConnectionsSnapshot): HarnessAccountRow[] {
  const { connections, profiles, credentialRefs } = snapshot
  const bindingsByHarness = new Map<string, (typeof connections.harnessAccounts)[number]>()
  for (const binding of connections.harnessAccounts) {
    if (!bindingsByHarness.has(binding.harnessId)) {
      bindingsByHarness.set(binding.harnessId, binding)
    }
  }
  const profilesByHarness = new Map<string, Array<(typeof profiles)[number]>>()
  for (const profile of profiles) {
    let list = profilesByHarness.get(profile.harnessId)
    if (!list) {
      list = []
      profilesByHarness.set(profile.harnessId, list)
    }
    list.push(profile)
  }
  // Usable credentials grouped by their lowercased host once, keeping credential order.
  const usableRefsByHost = new Map<
    string,
    Array<{ ref: (typeof credentialRefs)[number]; index: number }>
  >()
  for (let index = 0; index < credentialRefs.length; index += 1) {
    const ref = credentialRefs[index]!
    if (!usable(ref)) continue
    const host = ref.host.toLowerCase()
    let list = usableRefsByHost.get(host)
    if (!list) {
      list = []
      usableRefsByHost.set(host, list)
    }
    list.push({ ref, index })
  }
  const rows: HarnessAccountRow[] = []
  for (const harness of connections.availableHarnesses) {
    const bound = bindingsByHarness.get(harness.harnessId)
    const own = profilesByHarness.get(harness.harnessId) ?? []
    const boundId = bound?.profileId
    const options: ConnectionOption[] = [
      { value: DEVICE_DEFAULT_VALUE, label: DEVICE_DEFAULT_LABEL },
    ]
    let includesBound = boundId === DEVICE_DEFAULT_VALUE
    for (const profile of own) {
      options.push({ value: profile.id, label: profile.label })
      if (profile.id === boundId) includesBound = true
    }
    if (boundId !== undefined && !includesBound) {
      options.push({ value: boundId, label: 'Unavailable account', disabled: true })
    }
    // Match the credential order even when a harness accepts several hosts: its
    // matching per-host groups are merged by their original credential index.
    const accountCredentials: ConnectionOption[] = []
    const hosts = harness.accountHosts
    if (hosts.length > 0) {
      const seenHosts = new Set<string>()
      const lists: Array<Array<{ ref: (typeof credentialRefs)[number]; index: number }>> = []
      for (const host of hosts) {
        if (seenHosts.has(host)) continue
        seenHosts.add(host)
        const list = usableRefsByHost.get(host)
        if (list && list.length > 0) lists.push(list)
      }
      if (lists.length === 1) {
        for (const match of lists[0]!) {
          accountCredentials.push({
            value: match.ref.id,
            label: `${match.ref.label} · ${match.ref.host}`,
          })
        }
      } else if (lists.length > 1) {
        const positions = lists.map(() => 0)
        for (;;) {
          let bestList = -1
          let bestIndex = Number.POSITIVE_INFINITY
          for (let listIndex = 0; listIndex < lists.length; listIndex += 1) {
            const position = positions[listIndex]!
            const list = lists[listIndex]!
            if (position >= list.length) continue
            const match = list[position]!
            if (match.index < bestIndex) {
              bestIndex = match.index
              bestList = listIndex
            }
          }
          if (bestList < 0) break
          const match = lists[bestList]![positions[bestList]!]!
          positions[bestList] = positions[bestList]! + 1
          accountCredentials.push({
            value: match.ref.id,
            label: `${match.ref.label} · ${match.ref.host}`,
          })
        }
      }
    }
    // The host names account hosts only for a family that takes a workspace account.
    const accountFamily = hosts.length > 0 ? (harness.harnessId as HarnessAccountFamily) : undefined
    rows.push({
      harnessId: harness.harnessId,
      ...(accountFamily ? { accountFamily } : {}),
      ...(harness.version ? { version: harness.version } : {}),
      ...(harness.latestVersion ? { latestVersion: harness.latestVersion } : {}),
      ...(harness.update ? { update: harness.update } : {}),
      ...(harness.version && harness.latestVersion
        ? { outdated: isNewerHarnessVersion(harness.latestVersion, harness.version) }
        : {}),
      displayName: harness.displayName,
      value: boundId ?? DEVICE_DEFAULT_VALUE,
      options,
      accountCredentials,
    })
  }
  return rows
}

/**
 * Codes that mean the Dev Runtime cannot serve connections here at all — the channel is down, not
 * refusing a change. `unavailable` is deliberately absent: that is the code a manager or read model
 * reports after it ran, and it carries its own sentence.
 */
const DISCONNECTED_CODES: ReadonlySet<string> = new Set([
  'capability_unavailable',
  'workspace_unavailable',
  'runtime_node_unavailable',
  'channel_unauthenticated',
])

function errorCode(error: unknown): string {
  return typeof error === 'object' &&
    error !== null &&
    typeof (error as { code?: unknown }).code === 'string'
    ? (error as { code: string }).code
    : 'unavailable'
}

/** The runtime's own sentence for a refusal or failure, cleaned for display; never a secret. */
function errorMessage(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null) return undefined
  const message = (error as { message?: unknown }).message
  if (typeof message !== 'string') return undefined
  const clean = message.replace(/\s+/g, ' ').trim()
  return clean.length > 0 ? clean.slice(0, 300) : undefined
}

/** True when the error means the Dev Runtime cannot serve connections here. */
export function isConnectionsUnavailable(error: unknown): boolean {
  return DISCONNECTED_CODES.has(errorCode(error))
}

/** One sentence for a refused or failed connection change; never echoes a secret. */
export function connectionsNotice(action: string, error: unknown): string {
  switch (errorCode(error)) {
    case 'stale_version':
      return `${action} was not saved: connections changed elsewhere. The latest state is shown.`
    case 'identity_mismatch':
      return `${action} was refused: that credential belongs to another host or harness.`
    case 'incompatible':
      return `${action} was refused: SSH keys cannot be used here.`
    case 'invalid_state':
      return `${action} was refused: the credential or account is not ready.`
    case 'not_found':
      return `${action} was refused: the credential or account no longer exists.`
    case 'name_collision':
      return `${action} was refused: an account with that name already exists.`
    case 'no_new_version':
      return errorMessage(error) ?? `${action} finished, but nothing newer was installed.`
    default: {
      // A disconnected runtime has no sentence of its own to show; anything else that reported one
      // is the runtime's answer, and repeating it is the difference between "try again" and a fix
      // (`mise upgrade … exited with 1: npm provenance … did not verify`).
      if (isConnectionsUnavailable(error))
        return `${action} is unavailable: the desktop runtime is not connected.`
      const message = errorMessage(error)
      return message ? `${action} failed: ${message}` : `${action} failed. Try again.`
    }
  }
}

export const CONNECTIONS_UNAVAILABLE_TEXT = 'Connections are managed in ADEA Desktop.'
