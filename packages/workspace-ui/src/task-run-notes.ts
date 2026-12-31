import { createSignal } from 'solid-js'

/** What the runner is doing with a task, as its card and its row say it. */
export type TaskRunNote = Readonly<{
  /** `waiting`: nothing is wrong, and nothing here can start it yet (task-waiting.ts). */
  tone: 'progress' | 'blocked' | 'waiting'
  text: string
  /** The task's run ended without an answer (failed or cancelled): it waits for the person. */
  stopped?: true
}>

const sameNote = (a: TaskRunNote, b: TaskRunNote) =>
  a === b || (a.tone === b.tone && a.text === b.text && a.stopped === b.stopped)

/** Whether replacing `current` with `next` leaves every task's note unchanged. */
const sameNotes = (
  current: ReadonlyMap<string, TaskRunNote>,
  next: ReadonlyMap<string, TaskRunNote>
): boolean => {
  if (current === next) return true
  if (current.size !== next.size) return false
  for (const [taskId, note] of next) {
    const previous = current.get(taskId)
    if (!previous || !sameNote(previous, note)) return false
  }
  return true
}

/*
 * The runner lives in the shell; the Tasks sidebar is its own app. This is the one place both reach,
 * and it holds only what this window's runner last said, so a window without one says nothing.
 */
const initialNotes: ReadonlyMap<string, TaskRunNote> = new Map()
const [notes, setNotes] = createSignal<ReadonlyMap<string, TaskRunNote>>(initialNotes, {
  // The runner clears its notes in its own cleanup, so a closing shell writes inside its owner.
  ownedWrite: true,
})
let currentNotes = initialNotes

// Why queued tasks wait, where the runner has nothing to say about them.
const initialWaiting: ReadonlyMap<string, TaskRunNote> = new Map()
const [waiting, setWaiting] = createSignal<ReadonlyMap<string, TaskRunNote>>(initialWaiting, {
  ownedWrite: true,
})
let currentWaiting = initialWaiting

/** What this window's runner says about a task, or else why the task has not started. */
export const taskRunNote = (taskId: string): TaskRunNote | undefined =>
  notes().get(taskId) ?? waiting().get(taskId)

/** Replaces what this window's runner says; the shell's runner is the only caller. */
export const publishTaskRunNotes = (next: ReadonlyMap<string, TaskRunNote>) => {
  if (sameNotes(currentNotes, next)) return
  currentNotes = next
  setNotes(next)
}

/** Replaces why queued tasks wait; the shell is the only caller. */
export const publishTaskWaitingNotes = (next: ReadonlyMap<string, TaskRunNote>) => {
  if (sameNotes(currentWaiting, next)) return
  currentWaiting = next
  setWaiting(next)
}
