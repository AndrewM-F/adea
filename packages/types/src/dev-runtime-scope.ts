import type { Scope } from './dev-runtime'

/** Whether two scopes name the same account, workspace and machine. An absent scope matches nothing. */
export function sameScope(left: Scope | undefined, right: Scope | undefined): boolean {
  return Boolean(
    left &&
    right &&
    left.accountId === right.accountId &&
    left.workspaceId === right.workspaceId &&
    left.runtimeNodeId === right.runtimeNodeId
  )
}

/** One string per scope, for in-memory maps and comparisons. */
export function scopeKey(scope: Scope): string {
  return `${scope.accountId}/${scope.workspaceId}/${scope.runtimeNodeId}`
}
