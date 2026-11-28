/**
 * Development-build timings for adding a project and starting a session, in the console only:
 * nothing leaves the machine, and no project name or path is logged. A release build logs
 * nothing.
 */
export function startDevTiming(flow: string): (phase: string) => void {
  if (!import.meta.env?.DEV) return () => undefined
  const started = performance.now()
  return (phase) =>
    console.debug(`[dev-timing] ${flow}: ${phase} +${Math.round(performance.now() - started)}ms`)
}
