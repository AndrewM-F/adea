// Bounded, cancellation-aware waits for the Miniflare fixture harness. A stalled
// startup or dispose must fail within its bound, and an interruption must win over a
// pending wait, so cleanup always runs. Nothing here starts or stops a process itself.

export class BoundedError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'BoundedError'
  }
}

/** Anything with a readiness promise, which is all the harness needs of Miniflare. */
export interface ReadyInstance<T> {
  readonly ready: PromiseLike<T>
}

/** Anything the harness disposes, which is all it needs of Miniflare. */
export interface DisposableInstance {
  dispose(): unknown
}

export interface DeadlineOptions {
  readonly ms: number
  readonly label?: string
  readonly signal?: AbortSignal | undefined
}

export interface DisposeOptions {
  readonly ms?: number
  readonly label?: string
}

// Settles with the promise's outcome, or rejects when the bound passes or the signal
// aborts first. The input promise is always observed, even when the signal is already
// aborted, so a later rejection is handled rather than left unhandled during cleanup.
// The timer and listener are always released.
export function withDeadline<T>(
  promise: PromiseLike<T>,
  ms: number,
  label: string,
  signal?: AbortSignal
): Promise<T> {
  return new Promise<T>((ok, fail) => {
    let timer: ReturnType<typeof setTimeout> | undefined
    let settled = false
    // Releases the timer and the listener before the one settle this wait allows.
    const finish = (release: () => void): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
      release()
    }
    const succeed = (value: T): void => finish(() => ok(value))
    const reject = (error: unknown): void => finish(() => fail(error))
    const onAbort = (): void => reject(signal?.reason ?? new BoundedError(`${label} was aborted`))
    promise.then(succeed, reject)
    if (signal?.aborted) return onAbort()
    timer = setTimeout(
      () => reject(new BoundedError(`${label} did not finish within ${ms} ms`)),
      ms
    )
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

// Waits for a Miniflare instance to be ready, bounded and abortable.
export function startBounded<T>(
  instance: ReadyInstance<T>,
  { ms, signal, label = 'Miniflare startup' }: DeadlineOptions
): Promise<T> {
  return withDeadline(instance.ready, ms, label, signal)
}

// Disposes a Miniflare instance within a bound. A dispose that never settles is
// reported, not awaited forever.
export function disposeBounded(
  instance: DisposableInstance,
  { ms = 15_000, label = 'Miniflare dispose' }: DisposeOptions = {}
): Promise<void> {
  return withDeadline(
    Promise.resolve().then(() => instance.dispose()),
    ms,
    label
  ).then(() => undefined)
}
