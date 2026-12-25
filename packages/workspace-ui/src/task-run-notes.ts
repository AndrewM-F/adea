import { createSignal } from 'solid-js'

/** What the runner is doing with a task, as its card and its row say it. */
export type TaskRunNote = Readonly<{
  tone: 'progress' | 'blocked'
  text: string
  /** The task's run ended without an answer (failed or cancelled): it waits for the person. */
  stopped?: true
}>

/*
 * The runner lives in the shell; the Tasks sidebar is its own app. This is the one place both reach,
 * and it holds only what this window's runner last said, so a window without one says nothing.
 */
const [notes, setNotes] = createSignal<ReadonlyMap<string, TaskRunNote>>(new Map(), {
  // The runner clears its notes in its own cleanup, so a closing shell writes inside its owner.
  ownedWrite: true,
})

/** This window's runner note for a task, if it is doing anything with it. */
export const taskRunNote = (taskId: string): TaskRunNote | undefined => notes().get(taskId)

/** Replaces what this window's runner says; the shell's runner is the only caller. */
export const publishTaskRunNotes = (next: ReadonlyMap<string, TaskRunNote>) => void setNotes(next)
