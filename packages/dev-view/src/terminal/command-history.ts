// The commands run in a project's terminals, newest first, for the ADEA command input's inline
// suggestion (the grey rest of a remembered command after the caret). One list per project, shared
// by every terminal of the project and kept on this device, the way a shell keeps its own history
// file: a new terminal suggests what was run in the last one.
import { browserStorage } from '@adea-ai/state/persisted-storage'
import { createCurrentSignal } from '../current-signal'
import { rememberCommand } from './completions'

const STORAGE_KEY = 'adea.terminal.commandHistory.v1'
/** Commands kept per project. */
export const MAX_PROJECT_COMMANDS = 200
/** Projects kept; the least recently used goes first. */
export const MAX_PROJECTS = 50

type HistoryStorage = Pick<Storage, 'getItem' | 'setItem'>
/** Project key to its commands, newest first; the map's order is least recently used first. */
type Histories = ReadonlyMap<string, readonly string[]>

/** Reads a stored record, keeping only well-formed string lists. */
export function parseCommandHistories(raw: string | null | undefined): Histories {
  const histories = new Map<string, readonly string[]>()
  if (!raw) return histories
  try {
    const parsed: unknown = JSON.parse(raw)
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return histories
    for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (!Array.isArray(value)) continue
      const commands = value
        .filter((entry): entry is string => typeof entry === 'string' && entry.trim() !== '')
        .slice(0, MAX_PROJECT_COMMANDS)
      if (commands.length > 0) histories.set(key, commands)
    }
  } catch {
    // A damaged record starts empty; the next command writes a good one.
  }
  return histories
}

/** The histories with `command` first in `key`'s list, that project made the most recent. */
export function addProjectCommand(histories: Histories, key: string, command: string): Histories {
  const next = new Map(histories)
  const updated = rememberCommand(next.get(key) ?? [], command, MAX_PROJECT_COMMANDS)
  next.delete(key)
  if (updated.length > 0) next.set(key, updated)
  while (next.size > MAX_PROJECTS) next.delete(next.keys().next().value!)
  return next
}

let storage: HistoryStorage | undefined
let loaded = false
/** The stored text `histories` stands for. */
let known: string | null | undefined
/** What storage held at the first read: a terminal reads it while it draws, where no signal is set. */
let stored: Histories = new Map()
const [histories, setHistories] = createCurrentSignal<Histories>()

function ensureLoaded(): void {
  if (loaded) return
  loaded = true
  storage = browserStorage()
  known = storedText()
  stored = parseCommandHistories(known)
}

function storedText(): string | null | undefined {
  try {
    return storage?.getItem(STORAGE_KEY)
  } catch {
    // Storage may be blocked: history lasts for this page load.
    return known
  }
}

/**
 * The histories as they are stored now. A sign-out deletes them and another window adds to them
 * while this one stays open: what this window remembered must not show, or be saved, over that.
 */
function currentHistories(): Histories {
  const remembered = histories() ?? stored
  const text = storedText()
  return text === known ? remembered : parseCommandHistories(text)
}

/** A project's commands, newest first; reactive, so every terminal of the project follows it. */
export function projectCommandHistory(key: string): readonly string[] {
  ensureLoaded()
  return currentHistories().get(key) ?? []
}

/** Remembers a command a terminal of the project ran. */
export function rememberProjectCommand(key: string, command: string): void {
  ensureLoaded()
  if (command.trim() === '') return
  const next = addProjectCommand(currentHistories(), key, command)
  known = storedText()
  setHistories(next)
  try {
    const text = JSON.stringify(Object.fromEntries(next))
    storage?.setItem(STORAGE_KEY, text)
    if (storage) known = text
  } catch {
    // Storage may be full or blocked: the history holds for this page load.
  }
}

/** Tests only: forget what was loaded and read from `source` next time. */
export function resetCommandHistoryForTests(source?: HistoryStorage): void {
  loaded = source !== undefined
  storage = source
  known = source?.getItem(STORAGE_KEY)
  stored = parseCommandHistories(known)
  setHistories(undefined)
}
