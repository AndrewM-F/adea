import type { WorkspaceMembershipAndScope } from '@adea-ai/db'
import type { UserPrincipalRef } from '@adea-ai/types'

/**
 * The membership a request's principal was resolved with.
 *
 * Every workspace route resolves its principal and then, at once, reads that principal's membership
 * of the workspace in its path: two statements, on every request. The principal resolver reads both
 * in one and leaves the membership here for the permission check that follows.
 *
 * It is not a cache. An entry belongs to the one principal object the resolver just returned, so no
 * other request (nor a later resolution in the same one) can see it. The first check takes it, and
 * every later check reads the database again. A check that comes more than
 * {@link ACCESS_READ_MAX_AGE_MS} after the read, because the route waited for a body first, reads
 * again too, so a removed membership or a revoked role takes effect as soon as it did.
 */
export const ACCESS_READ_MAX_AGE_MS = 1_000

type Held = Readonly<{ at: number; read: WorkspaceMembershipAndScope; workspaceId: string }>

const held = new WeakMap<UserPrincipalRef, Held>()

/** Leaves the membership read with `principal` for its first permission check. */
export function holdWorkspaceAccess(
  principal: UserPrincipalRef,
  workspaceId: string,
  read: WorkspaceMembershipAndScope,
  now = Date.now()
): void {
  held.set(principal, { at: now, read, workspaceId })
}

/** Takes it: undefined when none was read, it was taken, it is old, or it is another workspace's. */
export function takeWorkspaceAccess(
  principal: UserPrincipalRef,
  workspaceId: string,
  now = Date.now()
): WorkspaceMembershipAndScope | undefined {
  const entry = held.get(principal)
  if (!entry || entry.workspaceId !== workspaceId) return undefined
  held.delete(principal)
  const age = now - entry.at
  return age >= 0 && age <= ACCESS_READ_MAX_AGE_MS ? entry.read : undefined
}

const WORKSPACE_PATH =
  /^\/api\/(?:v1\/)?workspaces\/([0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})(?:\/|$)/i

/** The workspace a request's path names, when it is a well-formed id. */
export function requestWorkspaceId(request: Request): string | undefined {
  return WORKSPACE_PATH.exec(new URL(request.url).pathname)?.[1]
}
