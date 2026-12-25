const RETRY_MS = 30_000

/**
 * Runs background work whose code loads when it first starts, and answers with how to stop it. Code
 * that could not load (the connection dropped) is asked for again until it is there or stopped.
 */
export function runLoaded<Module>(
  load: () => Promise<Module>,
  run: (module: Module) => () => void,
  retryMs = RETRY_MS
): () => void {
  let stopped = false
  let stop: (() => void) | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  const begin = () =>
    void load().then(
      (module) => {
        if (!stopped) stop = run(module)
      },
      () => {
        if (!stopped) timer = setTimeout(begin, retryMs)
      }
    )
  begin()
  return () => {
    stopped = true
    clearTimeout(timer)
    stop?.()
  }
}
