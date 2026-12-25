import type { Scope } from '../dev-runtime/channel/identity'

type RuntimeSessionView = Readonly<{ id: string; archived: boolean }>

type PresentedRuntimeSessionOptions = Readonly<{
  currentScope(): Scope | undefined
  resolveSession(id: string): RuntimeSessionView | undefined
}>

function scopeKey(scope: Scope): string {
  return JSON.stringify([scope.accountId, scope.workspaceId, scope.runtimeNodeId])
}

/**
 * Keeps each window's ephemeral visible-session hint only while the authenticated scope
 * and current host projection continue to validate it. The hint is not a
 * command grant and never supplies an operation scope.
 */
export function createPresentedRuntimeSession(options: PresentedRuntimeSessionOptions) {
  /** By window: `main`, or a pop-out's id. */
  const presented = new Map<string, Readonly<{ id: string; scopeKey: string }>>()

  function set(candidate: string | undefined, windowId = 'main'): void {
    presented.delete(windowId)
    if (!candidate || candidate.length > 128) return

    const scope = options.currentScope()
    if (!scope) return
    try {
      const session = options.resolveSession(candidate)
      if (session?.id === candidate && !session.archived)
        presented.set(windowId, { id: candidate, scopeKey: scopeKey(scope) })
    } catch {
      // A stale or unbound renderer hint simply clears presentation state.
    }
  }

  function current(windowId = 'main'): string | undefined {
    const shown = presented.get(windowId)
    if (!shown) return undefined
    const scope = options.currentScope()
    if (!scope || scopeKey(scope) !== shown.scopeKey) {
      presented.delete(windowId)
      return undefined
    }
    try {
      const session = options.resolveSession(shown.id)
      if (session?.id === shown.id && !session.archived) return shown.id
    } catch {
      // The hint is optional and expires when its host projection is unavailable.
    }
    presented.delete(windowId)
    return undefined
  }

  function revalidateAfterComposition(): void {
    const previous = [...presented]
    presented.clear()
    if (!previous.length) return
    const scope = options.currentScope()
    if (!scope) return
    for (const [windowId, shown] of previous)
      if (scopeKey(scope) === shown.scopeKey) set(shown.id, windowId)
  }

  return { current, revalidateAfterComposition, set }
}
