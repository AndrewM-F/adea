// The kind of shell a path names, for the features that depend on it.
export type ShellKindName = 'zsh' | 'bash' | 'fish' | 'pwsh' | 'unknown'

/** Local kind resolution matching the host wrapper registry's naming (Windows paths too). */
export function shellKindOf(shellPath: string): ShellKindName {
  const name = shellPath.split(/[\\/]/).pop()?.toLowerCase() ?? ''
  if (name.startsWith('zsh')) return 'zsh'
  if (name.startsWith('bash')) return 'bash'
  if (name.startsWith('fish')) return 'fish'
  if (name.startsWith('pwsh') || name.startsWith('powershell')) return 'pwsh'
  return 'unknown'
}
