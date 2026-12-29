// The shell each terminal runs (zsh, bash, fish…), by terminal id, so the pane's top bar can name
// it beside "Terminal" without loading the terminal pane's code.
import type { ShellProfile } from '@adea-ai/types/dev-runtime'

import { createCurrentSignal } from '../current-signal'

// `ownedWrite`: a terminal pane clears its own entry while it is being removed.
const [shells, setShells] = createCurrentSignal<ReadonlyMap<string, string>>(new Map(), {
  ownedWrite: true,
})

/** The shell's name for a terminal, or undefined until its pane reports one. */
export function terminalShellName(terminalId: string | undefined): string | undefined {
  return terminalId === undefined ? undefined : shells().get(terminalId)
}

/** Called by the terminal pane whenever its shell is known, and with undefined on close. */
export function reportTerminalShell(terminalId: string, shell: string | undefined): void {
  const current = shells()
  if (current.get(terminalId) === shell) return
  const next = new Map(current)
  if (shell) next.set(terminalId, shell)
  else next.delete(terminalId)
  setShells(next)
}

/**
 * A program path's name: `/opt/homebrew/bin/fish` is `fish`, `-zsh` (a login shell) is `zsh`,
 * `C:\Program Files\PowerShell\7\pwsh.exe` is `pwsh`.
 */
export function shellBasename(path: string): string {
  const name = path
    .slice(Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\')) + 1)
    .replace(/^-/, '')
  return name.replace(/\.exe$/i, '').toLowerCase()
}

/**
 * The shell a terminal runs, from the host's profiles: the profile it started with, else (an older
 * host that does not say) the account's login shell. Undefined when neither is known.
 */
export function profileShellName(
  profiles: readonly ShellProfile[],
  shellProfileId: string | undefined
): string | undefined {
  const profile =
    shellProfileId === undefined
      ? profiles.find((candidate) => candidate.login)
      : profiles.find((candidate) => candidate.id === shellProfileId)
  const program = profile?.argv[0]
  return program ? shellBasename(program) || undefined : undefined
}
