// The renderer's half of the opt-in startup trace (ADEA_STARTUP_TRACE=1). The window reports
// its own milestones once, measured on its clock; they are written on the shell's clock so one
// log reads as one timeline, from process start to a usable workspace.

type RendererStartupMarks = Readonly<{
  /** The renderer's `performance.now()` when it sent the report. */
  now: number
  marks: readonly Readonly<{ name: string; at: number }>[]
}>

const MARK_NAME = /^[a-z][a-z0-9-]{0,47}$/

/** Lines for the shell log, or none when the report is not one the renderer would send. */
export function rendererStartupLines(payload: unknown, shellNow: number): string[] {
  const report = payload as Partial<RendererStartupMarks> | undefined
  if (!report || typeof report.now !== 'number' || !Array.isArray(report.marks)) return []
  const lines: string[] = []
  for (const mark of report.marks.slice(0, 32)) {
    if (
      !mark ||
      typeof mark.name !== 'string' ||
      !MARK_NAME.test(mark.name) ||
      typeof mark.at !== 'number' ||
      !Number.isFinite(mark.at) ||
      mark.at > report.now
    )
      continue
    const at = Math.round(shellNow - (report.now - mark.at))
    lines.push(`desktop shell: startup renderer-${mark.name} ${at}ms`)
  }
  return lines
}
