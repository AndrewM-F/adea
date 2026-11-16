// Long synchronous walks (directory scans, template copies, janitor measurements) share one
// rule for handing the shell's event loop back between slices of work.

/** Time-sliced yielding: hands the event loop back whenever `sliceMs` of
 * synchronous work has passed since the last hand-back, so the host never
 * stalls longer than about one slice plus one filesystem call. */
export function createSlicedYield(
  now: () => number,
  sliceMs = 8,
  pause: () => Promise<void> = () => new Promise<void>((resolve) => setImmediate(resolve))
): () => Promise<void> {
  let sliceStart = now()
  return async () => {
    if (now() - sliceStart < sliceMs) return
    await pause()
    sliceStart = now()
  }
}
