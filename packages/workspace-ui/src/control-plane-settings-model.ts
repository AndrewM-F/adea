// Pure presentation and validation for Workspace settings › Providers. No Solid,
// no network: the pane imports these and the unit suite exercises them directly.
import type { ApiProviderKey, ApiProviderKeyStatus } from '@adea-ai/api-client'

export type StatusTone = 'destructive' | 'outline' | 'secondary' | 'success' | 'warning'

const connectionStatusLabels: Readonly<Record<ApiProviderKeyStatus, string>> = {
  active: 'Active',
  expired: 'Expired',
  revoked: 'Revoked',
  secret_required: 'Secret required',
}

const connectionStatusTones: Readonly<Record<ApiProviderKeyStatus, StatusTone>> = {
  active: 'success',
  expired: 'warning',
  revoked: 'destructive',
  secret_required: 'warning',
}

export function connectionStatusLabel(connection: ApiProviderKey): string {
  return connectionStatusLabels[connection.status]
}

export function connectionStatusTone(connection: ApiProviderKey): StatusTone {
  return connectionStatusTones[connection.status]
}

export function connectionDetail(connection: ApiProviderKey): string {
  const parts = ['API key']
  if (connection.rotatedAt) parts.push(`replaced ${shortDate(connection.rotatedAt)}`)
  else parts.push(`added ${shortDate(connection.createdAt)}`)
  if (connection.expiresAt && connection.status !== 'revoked')
    parts.push(`expires ${shortDate(connection.expiresAt)}`)
  return parts.join(' · ')
}

function shortDate(value: string): string {
  const time = Date.parse(value)
  return Number.isFinite(time) ? new Date(time).toISOString().slice(0, 10) : value
}

/** Rotate and revoke apply to keys the machine's vault still holds. */
export function canChangeConnection(connection: ApiProviderKey): boolean {
  return connection.status !== 'revoked'
}

type ErrorLike = Readonly<{ code?: unknown; status?: unknown }>

function errorFields(error: unknown): ErrorLike {
  return typeof error === 'object' && error !== null ? (error as ErrorLike) : {}
}

/**
 * Text for provider keys that could not load. Only the desktop app on the workspace's machine
 * answers for them, so anywhere else the list is missing rather than failing.
 */
export function providerKeysLoadNotice(error: unknown): string {
  const { code, status } = errorFields(error)
  if (code === 'pi_device_unavailable')
    return "Pi host isn't running. Start it to manage providers."
  if (status === 404) return 'Manage providers in ADEA Desktop.'
  if (status === 401) return 'Sign in to see this.'
  return 'Providers could not be loaded. Try again.'
}

/** Text for a failed change; `action` names what was attempted. */
export function controlPlaneActionNotice(action: string, error: unknown): string {
  const { code, status } = errorFields(error)
  switch (code) {
    case 'CREDENTIAL_SECRET_INVALID':
      return 'The vault did not accept that secret.'
    case 'CREDENTIAL_CONNECTOR_IN_USE':
    case 'CREDENTIAL_EXISTS':
      return 'Already connected. Replace its key instead.'
    case 'provider_not_supported_on_device':
      return "This machine's Pi host cannot use keys for that provider, and ADEA never stores provider keys in the cloud."
    case 'pi_device_unavailable':
      return "Pi host isn't running. Start it and try again."
    default:
      break
  }
  if (status === 403) return 'Only workspace owners and admins can change this.'
  if (status === 409)
    return `${action} conflicted with a newer change. The list was refreshed; try again.`
  if (status === 400 || status === 422)
    return `${action} was rejected. Check the fields and try again.`
  if (status === 404) return `${action} failed: the item no longer exists or is not offered yet.`
  if (code === 'CONTROL_PLANE_UNAVAILABLE' || status === 503)
    return 'Control Plane unavailable. Try later.'
  return `${action} failed. Try again.`
}

/** A user-facing problem with a secret, or null when the machine's vault would accept it. */
export function secretProblem(secret: string): string | null {
  if (secret.length < 8) return 'The key must be at least 8 characters.'
  if (secret.length > 65_536) return 'The key is too long.'
  for (const character of secret) {
    const code = character.codePointAt(0) ?? 0
    if (code < 0x20 || code === 0x7f)
      return 'The key cannot contain line breaks or control characters.'
  }
  return null
}
