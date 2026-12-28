// A short identity query run as a child process without holding the main thread: the probes
// behind supervision run every few seconds for each component, and a synchronous spawn froze the
// desktop for the whole query (PowerShell's start-up alone is hundreds of milliseconds).

export type Captured = Readonly<{ exitCode: number | null; stdout: string }>

/** Runs `argv` with stderr closed and no stdin unless the owner supplies bounded input.
 * Its stdout and run time are bounded; optional cancellation kills the owned child. */
export async function captureOutput(
  argv: readonly string[],
  options: Readonly<{
    timeoutMs: number
    maxBytes: number
    input?: Uint8Array | ReadableStream<Uint8Array>
    signal?: AbortSignal
    cwd?: string
    windowsHide?: boolean
    env?: Record<string, string>
  }>
): Promise<Captured> {
  const child = Bun.spawn([...argv], {
    stdin: options.input ?? 'ignore',
    ...(options.signal ? { signal: options.signal } : {}),
    ...(options.cwd ? { cwd: options.cwd } : {}),
    stdout: 'pipe',
    stderr: 'ignore',
    timeout: options.timeoutMs,
    killSignal: 'SIGKILL',
    ...(options.windowsHide ? { windowsHide: true } : {}),
    ...(options.env ? { env: options.env } : {}),
  })
  const chunks: Uint8Array[] = []
  let total = 0
  const reader = child.stdout.getReader()
  // The time bound kills only the child. A descendant that inherited stdout would keep the pipe
  // open, so once the child is killed, stop reading rather than wait for that descendant.
  void child.exited.then(
    () => {
      if (child.signalCode !== null) reader.cancel().catch(() => {})
    },
    () => reader.cancel().catch(() => {})
  )
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      total += value.byteLength
      if (total > options.maxBytes) {
        throw new Error('query output exceeds its bound')
      }
      chunks.push(value)
    }
  } catch (error) {
    // Do not return while a failed read can leave the query alive.
    try {
      child.kill('SIGKILL')
      await child.exited
    } catch {
      // The original read or bound failure remains the answer.
    }
    throw error
  } finally {
    reader.releaseLock()
  }
  const exitCode = await child.exited
  // Killed at the time bound: no answer, whatever was printed before.
  if (child.signalCode !== null || options.signal?.aborted) throw new Error('query timed out')
  return { exitCode, stdout: Buffer.concat(chunks).toString('utf8') }
}
