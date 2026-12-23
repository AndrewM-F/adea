// A short identity query run as a child process without holding the main thread: the probes
// behind supervision run every few seconds for each component, and a synchronous spawn froze the
// desktop for the whole query (PowerShell's start-up alone is hundreds of milliseconds).

export type Captured = Readonly<{ exitCode: number | null; stdout: string }>

/** Runs `argv` with stdin and stderr closed; its stdout is bounded, its run time too. */
export async function captureOutput(
  argv: readonly string[],
  options: Readonly<{
    timeoutMs: number
    maxBytes: number
    windowsHide?: boolean
    env?: Record<string, string>
  }>
): Promise<Captured> {
  const child = Bun.spawn([...argv], {
    stdin: 'ignore',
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
  void child.exited.then(() => {
    if (child.signalCode !== null) reader.cancel().catch(() => {})
  })
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      total += value.byteLength
      if (total > options.maxBytes) {
        child.kill('SIGKILL')
        throw new Error('query output exceeds its bound')
      }
      chunks.push(value)
    }
  } finally {
    reader.releaseLock()
  }
  const exitCode = await child.exited
  // Killed at the time bound: no answer, whatever was printed before.
  if (child.signalCode !== null) throw new Error('query timed out')
  return { exitCode, stdout: Buffer.concat(chunks).toString('utf8') }
}
