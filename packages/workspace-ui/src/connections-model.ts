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

import type { WorkspaceConnectionsSnapshot } from './platform'

/** The select value meaning "no workspace binding — use the device default". */
export const DEVICE_DEFAULT_VALUE = ''
const DEVICE_DEFAULT_LABEL = 'Use device default'

/** Git hosts every workspace offers even before a credential exists. */
const DEFAULT_GIT_HOSTS = ['github.com', 'gitlab.com', 'bitbucket.org'] as const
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

function versionParts(version: string): number[] {
  return (version.match(/\d+(?:\.\d+)*/)?.[0] ?? '')
    .split('.')
    .map((part) => Number.parseInt(part, 10))
    .map((part) => (Number.isFinite(part) ? part : 0))
}

// A dated build (`2026.12.02-5c6ebdc`, Cursor's format): two builds of one day differ only by
// their commit, and the feed only ever names the current one.
const DATED_BUILD = /^(\d{4}\.\d{1,2}\.\d{1,2})-([0-9a-f]{6,40})$/

/** True when `latest` is a newer version than `installed`: dotted, or a different dated build. */
export function isNewerHarnessVersion(latest: string, installed: string): boolean {
  const left = versionParts(latest)
  const right = versionParts(installed)
  for (let index = 0; index < Math.max(left.length, right.length); index += 1) {
    const difference = (left[index] ?? 0) - (right[index] ?? 0)
    if (difference !== 0) return difference > 0
  }
  const leftBuild = DATED_BUILD.exec(latest.trim())
  const rightBuild = DATED_BUILD.exec(installed.trim())
  return Boolean(leftBuild && rightBuild && leftBuild[2] !== rightBuild[2])
}

function usable(ref: CredentialRef): boolean {
  return ref.state === 'ready' && ref.kind !== 'ssh_key'
}

/** The bound value is always present as an option, so a binding to a
 *  reference that became unusable renders truthfully instead of vanishing. */
function withBound(
  options: ConnectionOption[],
  boundId: string | undefined,
  boundLabel: (id: string) => string
): ConnectionOption[] {
  if (boundId === undefined || options.some((option) => option.value === boundId)) return options
  return [...options, { value: boundId, label: boundLabel(boundId), disabled: true }]
}

function refLabel(refs: readonly CredentialRef[], id: string): string {
  const ref = refs.find((entry) => entry.id === id)
  return ref ? `${ref.label} (${ref.state})` : 'Unavailable credential'
}

export function gitHostingRows(snapshot: WorkspaceConnectionsSnapshot): GitHostingRow[] {
  const { connections, credentialRefs } = snapshot
  const accountHosts = new Set(
    connections.availableHarnesses.flatMap((harness) => harness.accountHosts)
  )
  const hosts = new Set<string>(DEFAULT_GIT_HOSTS)
  for (const binding of connections.gitHosting) hosts.add(binding.host)
  for (const ref of credentialRefs) {
    const host = ref.host.toLowerCase()
    if (ref.kind !== 'ssh_key' && !PROVIDER_HOSTS.has(host) && !accountHosts.has(host))
      hosts.add(host)
  }
  // The hosts every workspace offers come first, in their own order; the rest follow by name.
  const defaults: readonly string[] = DEFAULT_GIT_HOSTS
  const ordered = [...defaults, ...[...hosts].filter((host) => !defaults.includes(host)).toSorted()]
  return ordered.map((host) => {
    const bound = connections.gitHosting.find((binding) => binding.host === host)
    const options = withBound(
      [
        { value: DEVICE_DEFAULT_VALUE, label: DEVICE_DEFAULT_LABEL },
        ...credentialRefs
          .filter((ref) => ref.host.toLowerCase() === host && usable(ref))
          .map((ref) => ({ value: ref.id, label: ref.label })),
      ],
      bound?.credentialRefId,
      (id) => refLabel(credentialRefs, id)
    )
    return {
      host,
      value: bound?.credentialRefId ?? DEVICE_DEFAULT_VALUE,
      options,
    }
  })
}

export function harnessAccountRows(snapshot: WorkspaceConnectionsSnapshot): HarnessAccountRow[] {
  const { connections, profiles, credentialRefs } = snapshot
  return connections.availableHarnesses.map((harness) => {
    const bound = connections.harnessAccounts.find(
      (binding) => binding.harnessId === harness.harnessId
    )
    const own = profiles.filter((profile) => profile.harnessId === harness.harnessId)
    const options = withBound(
      [
        { value: DEVICE_DEFAULT_VALUE, label: DEVICE_DEFAULT_LABEL },
        ...own.map((profile) => ({ value: profile.id, label: profile.label })),
      ],
      bound?.profileId,
      () => 'Unavailable account'
    )
    // The host names account hosts only for a family that takes a workspace account.
    const accountFamily =
      harness.accountHosts.length > 0 ? (harness.harnessId as HarnessAccountFamily) : undefined
    return {
      harnessId: harness.harnessId,
      ...(accountFamily ? { accountFamily } : {}),
      ...(harness.version ? { version: harness.version } : {}),
      ...(harness.latestVersion ? { latestVersion: harness.latestVersion } : {}),
      ...(harness.update ? { update: harness.update } : {}),
      ...(harness.version && harness.latestVersion
        ? { outdated: isNewerHarnessVersion(harness.latestVersion, harness.version) }
        : {}),
      displayName: harness.displayName,
      value: bound?.profileId ?? DEVICE_DEFAULT_VALUE,
      options,
      accountCredentials: credentialRefs
        .filter((ref) => harness.accountHosts.includes(ref.host.toLowerCase()) && usable(ref))
        .map((ref) => ({ value: ref.id, label: `${ref.label} · ${ref.host}` })),
    }
  })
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
