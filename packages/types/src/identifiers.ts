/**
 * Typed Adea identifiers. A brand exists only at the type level: the wire, the stored value and
 * every DTO field stay a plain string, so nothing about bytes or responses changes. A value gets a
 * brand only through its `parse*` function at the edge where it enters typed code.
 *
 * The check each parser applies is the non-empty string check. The UUID grammars the server
 * already enforces are per boundary (for example `isUuidV1ToV5` in `apps/web/src/server/uuid-input.ts`
 * for task and account requests, `isUuidV1ToV8` for retention requests), and the routes keep
 * those checks where they are. Unifying them would change which ids existing routes accept.
 *
 * This module imports nothing: it must stay Effect-free like the rest of the portable package.
 */

declare const idBrand: unique symbol

export type Id<K extends string> = string & { readonly [idBrand]: K }

export type WorkspaceId = Id<'WorkspaceId'>
export type ProjectId = Id<'ProjectId'>
export type AgentId = Id<'AgentId'>
export type DeviceId = Id<'DeviceId'>
export type UserId = Id<'UserId'>

function nonEmpty(kind: string, value: string): string {
  if (typeof value !== 'string' || value.length === 0) {
    throw new TypeError(`${kind} must be a non-empty string`)
  }
  return value
}

export function parseWorkspaceId(value: string): WorkspaceId {
  return nonEmpty('WorkspaceId', value) as WorkspaceId
}

export function parseProjectId(value: string): ProjectId {
  return nonEmpty('ProjectId', value) as ProjectId
}

export function parseAgentId(value: string): AgentId {
  return nonEmpty('AgentId', value) as AgentId
}

export function parseDeviceId(value: string): DeviceId {
  return nonEmpty('DeviceId', value) as DeviceId
}

export function parseUserId(value: string): UserId {
  return nonEmpty('UserId', value) as UserId
}
