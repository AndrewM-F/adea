// The worktree mode the Dev sidebar last knew for a runtime scope. The sidebar reads GitButler's
// state over the runtime after it mounts; until that answer lands it does not know whether
// worktrees are on, and drawing worktree-mode controls (the "New worktree" row and buttons) on a
// guess flashed them on every switch into the Dev view for people with worktrees off. The last
// state is kept here for the page's life, and the mode on the device, so the first frame draws
// the person's real mode.
import type { GitButlerState, Scope } from '@adea-ai/types/dev-runtime'

export type WorktreeMode = 'on' | 'off'

export const WORKTREE_MODE_STORAGE_PREFIX = 'adea.dev.worktree-mode.v1.'

type ModeStorage = Pick<Storage, 'getItem' | 'setItem'>

function browserStorage(): ModeStorage | undefined {
  try {
    return typeof localStorage === 'undefined' ? undefined : localStorage
  } catch {
    return undefined
  }
}

const scopeKey = (scope: Scope) => `${scope.accountId}/${scope.workspaceId}/${scope.runtimeNodeId}`

/** Last read per scope; null is a runtime without GitButler support, which keeps worktree mode. */
const states = new Map<string, GitButlerState | null>()

const modeOf = (state: GitButlerState | null): WorktreeMode =>
  state?.worktrees === false ? 'off' : 'on'

/** The state this page last read for the scope, if any. */
export function cachedGitButlerState(scope: Scope | undefined): GitButlerState | undefined {
  return scope ? (states.get(scopeKey(scope)) ?? undefined) : undefined
}

/** The scope's worktree mode as last known on this page or device; undefined until first known. */
export function knownWorktreeMode(
  scope: Scope | undefined,
  storage: ModeStorage | undefined = browserStorage()
): WorktreeMode | undefined {
  if (!scope) return undefined
  const key = scopeKey(scope)
  if (states.has(key)) return modeOf(states.get(key) ?? null)
  try {
    const saved = storage?.getItem(WORKTREE_MODE_STORAGE_PREFIX + key)
    return saved === 'on' || saved === 'off' ? saved : undefined
  } catch {
    return undefined
  }
}

/** Keeps a read's answer: the state (null when GitButler is unsupported) and its mode. */
export function rememberGitButlerState(
  scope: Scope | undefined,
  state: GitButlerState | null,
  storage: ModeStorage | undefined = browserStorage()
): void {
  if (!scope) return
  const key = scopeKey(scope)
  states.set(key, state)
  try {
    storage?.setItem(WORKTREE_MODE_STORAGE_PREFIX + key, modeOf(state))
  } catch {
    // The mode still holds for this page.
  }
}

/** Tests: forgets the page's reads. */
export function forgetGitButlerStates(): void {
  states.clear()
}
