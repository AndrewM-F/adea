/*
 * Where "Send to chat" goes: the chat in front of the person for this session, else the terminal
 * running the agent, else the person picks. One rule for every browser action, pure so it is
 * tested without a page:
 *
 * 1. A chat that can take files and is on screen wins. Of several, the one used last; with none
 *    used yet, the person picks.
 * 2. Otherwise a terminal: the focused pane, else the one used last, else the only one.
 * 3. Several terminals and no sign which one: the person picks.
 */

export type SendTargetKind = 'chat' | 'terminal'

export type SendTargetCandidate = Readonly<{
  id: string
  kind: SendTargetKind
  /** What the picker names it: "Chat", or the terminal pane's title. */
  label: string
  /** The chat's tray takes files (images and context files); a terminal only takes text. */
  takesFiles: boolean
  /** The pane holds focus now. */
  focused: boolean
  /** When the person last worked in it (ms), if they did since the browser opened. */
  lastUsedAt?: number
}>

export type SendTargetChoice<T extends SendTargetCandidate = SendTargetCandidate> =
  | Readonly<{ kind: 'target'; target: T }>
  | Readonly<{ kind: 'pick'; targets: readonly T[] }>
  | Readonly<{ kind: 'none' }>

function latest<T extends SendTargetCandidate>(targets: readonly T[]): T | undefined {
  let best: T | undefined
  for (const target of targets)
    if (target.lastUsedAt !== undefined && (best?.lastUsedAt ?? -1) < target.lastUsedAt)
      best = target
  return best
}

/**
 * The target for a send. `needsFiles` is true for content only a chat can take as it is (an
 * image): a terminal is then not a target, and the caller offers another way (copy) instead.
 */
export function chooseSendTarget<T extends SendTargetCandidate>(
  candidates: readonly T[],
  options: Readonly<{ needsFiles?: boolean }> = {}
): SendTargetChoice<T> {
  const chats = candidates.filter((candidate) => candidate.kind === 'chat' && candidate.takesFiles)
  if (chats.length === 1) return { kind: 'target', target: chats[0]! }
  if (chats.length > 1) {
    const focused = chats.find((chat) => chat.focused) ?? latest(chats)
    return focused ? { kind: 'target', target: focused } : { kind: 'pick', targets: chats }
  }
  if (options.needsFiles) return { kind: 'none' }
  const terminals = candidates.filter((candidate) => candidate.kind === 'terminal')
  const focused = terminals.find((terminal) => terminal.focused) ?? latest(terminals)
  if (focused) return { kind: 'target', target: focused }
  if (terminals.length === 1) return { kind: 'target', target: terminals[0]! }
  if (terminals.length > 1) return { kind: 'pick', targets: terminals }
  return { kind: 'none' }
}

/** The words a toast uses for where something went. */
export function sentToWords(target: Pick<SendTargetCandidate, 'kind'>): string {
  return target.kind === 'chat' ? 'the chat' : 'the terminal'
}
