// The prompt context the shell wrapper reports (X events) and what the toolbar chips make of it.
// Pure functions; the wrapper sends raw values and the renderer reads them here.

/** Fields the wrapper sends, each when it changes. */
export const PROMPT_CONTEXT_FIELDS = [
  'conda',
  'venv',
  'ssh',
  'user',
  'host',
  'k8s',
  'vcs',
  'gitstatus',
  'gitdiff',
  'pr',
] as const
export type PromptContextField = (typeof PROMPT_CONTEXT_FIELDS)[number]
export type PromptContext = Readonly<Partial<Record<PromptContextField, string>>>

export function isPromptContextField(field: string): field is PromptContextField {
  return (PROMPT_CONTEXT_FIELDS as readonly string[]).includes(field)
}

/**
 * `git status --porcelain=v2 --branch` read by the wrapper as "<ab> <changed>", where <ab> is the
 * "+ahead -behind" pair (absent without an upstream). Undefined when the tree is clean and level.
 */
export function gitStatusSummary(
  value: string | undefined
): { ahead: number; behind: number; changed: number; label: string } | undefined {
  if (!value) return undefined
  const match = /^(?:\+(\d+) -(\d+))?\s*(\d+)$/.exec(value.trim())
  if (!match) return undefined
  const ahead = Number(match[1] ?? 0)
  const behind = Number(match[2] ?? 0)
  const changed = Number(match[3])
  const parts = [
    ahead > 0 ? `↑${ahead}` : '',
    behind > 0 ? `↓${behind}` : '',
    changed > 0 ? `●${changed}` : '',
  ].filter(Boolean)
  return parts.length > 0 ? { ahead, behind, changed, label: parts.join(' ') } : undefined
}

/** `git diff --shortstat HEAD`: "3 files changed, 10 insertions(+), 2 deletions(-)" → "+10 −2". */
export function gitDiffSummary(
  value: string | undefined
): { files: number; insertions: number; deletions: number; label: string } | undefined {
  if (!value) return undefined
  const files = Number(/(\d+) files? changed/.exec(value)?.[1] ?? 0)
  const insertions = Number(/(\d+) insertions?\(\+\)/.exec(value)?.[1] ?? 0)
  const deletions = Number(/(\d+) deletions?\(-\)/.exec(value)?.[1] ?? 0)
  if (files === 0 && insertions === 0 && deletions === 0) return undefined
  return { files, insertions, deletions, label: `+${insertions} −${deletions}` }
}

/** "git@host:group/repo.git" or "https://host/group/repo.git" → "https://host/group/repo". */
export function remoteWebUrl(remote: string): string | undefined {
  const trimmed = remote.trim().replace(/\.git$/, '')
  const ssh = /^(?:ssh:\/\/)?[^@\s]+@([^:/\s]+)(?::\d+)?[:/](.+)$/.exec(trimmed)
  if (ssh) return `https://${ssh[1]}/${ssh[2]!.replace(/^\/+/, '')}`
  const web = /^https?:\/\/(?:[^@/\s]+@)?([^/\s]+)\/(.+)$/.exec(trimmed)
  if (web) return `https://${web[1]}/${web[2]}`
  return undefined
}

/** The wrapper's "<remote>|<number>": GitHub's pull request (#12) or GitLab's merge request (!12). */
export function reviewRequest(
  value: string | undefined
): { kind: 'pull' | 'merge'; number: number; label: string; href?: string } | undefined {
  if (!value) return undefined
  const separator = value.lastIndexOf('|')
  const number = Number(value.slice(separator + 1))
  if (separator < 0 || !Number.isSafeInteger(number) || number <= 0) return undefined
  const remote = value.slice(0, separator)
  const web = remoteWebUrl(remote)
  if (/github/i.test(remote))
    return {
      kind: 'pull',
      number,
      label: `#${number}`,
      ...(web ? { href: `${web}/pull/${number}` } : {}),
    }
  return {
    kind: 'merge',
    number,
    label: `!${number}`,
    ...(web ? { href: `${web}/-/merge_requests/${number}` } : {}),
  }
}

/** "jj:main abc123", "hg:default", "svn:^/branches/x" → the tool and what to show. */
export function otherVcs(
  value: string | undefined
): { tool: 'jj' | 'hg' | 'svn'; label: string } | undefined {
  const match = /^(jj|hg|svn):(.*)$/s.exec(value ?? '')
  if (!match) return undefined
  const tool = match[1] as 'jj' | 'hg' | 'svn'
  let label = match[2]!.trim()
  if (tool === 'svn') {
    const path = label.replace(/^\^\//, '')
    label = /^trunk(\/|$)/.test(path)
      ? 'trunk'
      : (/(?:branches|tags)\/([^/]+)/.exec(path)?.[1] ?? path)
  }
  return label ? { tool, label } : undefined
}

const SHELLS = new Set([
  'bash',
  'zsh',
  'fish',
  'sh',
  'dash',
  'ksh',
  'tcsh',
  'csh',
  'nu',
  'pwsh',
  'xonsh',
  'elvish',
])

/** The command's words, past `env VAR=x`, assignments and `sudo`/`exec`. */
function commandWords(command: string): string[] {
  const words = command.trim().split(/\s+/).filter(Boolean)
  while (words.length > 0) {
    const first = words[0]!
    if (
      /^[A-Za-z_][A-Za-z0-9_]*=/.test(first) ||
      ['env', 'sudo', 'exec', 'command'].includes(first)
    )
      words.shift()
    else break
  }
  return words
}

/** A remote login running in the terminal: `ssh user@host`, `mosh host`, `et host`. */
export function remoteLogin(command: string | undefined): string | undefined {
  if (!command) return undefined
  const words = commandWords(command)
  const tool = words[0]?.split('/').at(-1)
  if (!tool || !['ssh', 'mosh', 'et', 'autossh'].includes(tool)) return undefined
  // ssh's options that take a value.
  const withValue = new Set('BbcDEeFIiJLlmOoPpQRSWw'.split('').map((letter) => `-${letter}`))
  for (let index = 1; index < words.length; index++) {
    const word = words[index]!
    if (word === '--') return words[index + 1]
    if (word.startsWith('-')) {
      if (withValue.has(word)) index++
      continue
    }
    return word
  }
  return undefined
}

/** A shell started inside the terminal's shell (`bash`, `nix-shell`, `poetry shell`, …). */
export function subshell(command: string | undefined): string | undefined {
  if (!command) return undefined
  const words = commandWords(command)
  const tool = words[0]?.split('/').at(-1)
  if (!tool) return undefined
  if (
    SHELLS.has(tool) &&
    !words.slice(1).some((word) => word === '-c' || /\.(sh|bash|zsh|fish)$/.test(word))
  )
    return tool
  if (tool === 'nix-shell') return 'nix-shell'
  if (tool === 'nix' && words[1] === 'develop') return 'nix develop'
  if (['poetry', 'pipenv', 'devbox', 'hatch'].includes(tool) && words[1] === 'shell')
    return `${tool} shell`
  return undefined
}

/** The date and time chips: a short local date, and the time on a 12 or 24 hour clock. */
export function formatClock(
  now: Date,
  style: 'date' | 'time12' | 'time24',
  locale?: string
): string {
  if (style === 'date')
    return new Intl.DateTimeFormat(locale, {
      weekday: 'short',
      month: 'short',
      day: 'numeric',
    }).format(now)
  return new Intl.DateTimeFormat(locale, {
    hour: 'numeric',
    minute: '2-digit',
    hour12: style === 'time12',
  }).format(now)
}
