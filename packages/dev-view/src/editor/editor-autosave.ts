// When an edited file saves itself. A small controller the editor drives: it is told about each
// edit and each loss of focus, and calls `save` when the chosen mode says so. It never saves a
// file that has nothing to save or that is in a conflict (that needs the person's choice). A save
// asked for while one is still running starts when that one ends, so the last edit is never left.
import type { EditorAutosave } from './editor-preferences'

export type AutosaveScheduler = Readonly<{
  set(run: () => void, ms: number): unknown
  clear(handle: unknown): void
}>

const realScheduler: AutosaveScheduler = {
  set: (run, ms) => setTimeout(run, ms),
  clear: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
}

export type AutosaveController = Readonly<{
  /** An edit happened. */
  edited(): void
  /** The editor lost focus. */
  blurred(): void
  /** The mode changed in Settings. */
  setMode(mode: EditorAutosave): void
  /** Stops any pending save, for when the editor closes. */
  dispose(): void
}>

export function createAutosave(options: {
  mode: EditorAutosave
  delayMs: number
  /** True when there is something to write and nothing blocks writing it. */
  canSave(): boolean
  save(): Promise<void> | void
  scheduler?: AutosaveScheduler
}): AutosaveController {
  const scheduler = options.scheduler ?? realScheduler
  let mode = options.mode
  let pending: unknown
  let running = false
  // A save was asked for while one ran: the later text needs one of its own.
  let again = false

  const cancel = () => {
    if (pending !== undefined) scheduler.clear(pending)
    pending = undefined
  }
  const run = async (): Promise<void> => {
    cancel()
    if (running) {
      again = true
      return
    }
    if (!options.canSave()) return
    running = true
    try {
      await options.save()
    } finally {
      running = false
      if (again) {
        again = false
        void run()
      }
    }
    if (!again) return
    again = false
    await run()
  }

  return {
    edited() {
      if (mode !== 'delay') return
      cancel()
      pending = scheduler.set(() => void run(), options.delayMs)
    },
    blurred() {
      if (mode === 'blur') void run()
      else if (mode === 'delay' && pending !== undefined) void run()
    },
    setMode(next) {
      mode = next
      if (mode !== 'delay') cancel()
      if (mode === 'off') again = false
    },
    dispose() {
      cancel()
      again = false
    },
  }
}
