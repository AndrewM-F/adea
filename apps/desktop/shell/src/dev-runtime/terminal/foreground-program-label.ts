type ForegroundLabelInput = Readonly<{
  pid?: number | null | undefined
  foreground?: Readonly<{ pid: number; name: string }> | null | undefined
}>

/** Restore a display label, never the process arguments (which can contain expanded secrets). */
export function foregroundProgramLabel(terminal: ForegroundLabelInput): string | undefined {
  const foreground = terminal.foreground
  if (!foreground || foreground.pid === terminal.pid) return undefined
  const name = foreground.name.trim().split(/[\\/]/).pop()
  return name && /^[A-Za-z0-9][A-Za-z0-9_.+-]{0,127}$/.test(name) ? name : undefined
}
