// Claude sign-in inside a sandbox (Dec 11 feedback: `/login` failed with HTTP 401). The sandbox's
// proxy refuses to pass an Anthropic token on ("OAuth refresh denied (no authorizing binding)")
// until the person's `sbx` has approved the anthropic credential. `sbx` asks for that approval
// only on an interactive run; ADEA creates sandboxes with no one to answer, so the credential was
// always withheld. Andrew chose (Dec 11) that ADEA adds the approval itself: an `anthropic` entry
// under `bindings` in sbx's credentials.yaml. The file holds approvals, never secrets. An entry the
// person already has is theirs and is left exactly as it is.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

/** Where `sbx` keeps its credential approvals on this computer. */
export function sbxCredentialsFile(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
  home: string = homedir()
): string | undefined {
  if (platform === 'win32')
    return env.APPDATA ? join(env.APPDATA, 'sbx', 'credentials.yaml') : undefined
  return join(home, '.config', 'sbx', 'credentials.yaml')
}

/**
 * The hosts Claude Code reaches with its sign-in: the built-in anthropic service's domains, and
 * platform.claude.com, where Claude Code refreshes its subscription token.
 */
const ANTHROPIC_DOMAINS = [
  'api.anthropic.com',
  'console.anthropic.com',
  'claude.ai',
  'platform.claude.com',
  'mcp-proxy.anthropic.com',
] as const

function anthropicEntry(indent: string): string[] {
  const list = `[${ANTHROPIC_DOMAINS.join(', ')}]`
  return [
    `${indent}anthropic:`,
    `${indent}${indent}apiKey:`,
    `${indent}${indent}${indent}domains: ${list}`,
    `${indent}${indent}oauth:`,
    `${indent}${indent}${indent}domains: ${list}`,
  ]
}

export type BindingResult = 'added' | 'present' | 'skipped'

/**
 * Adds the anthropic approval to `file` when it has none. `skipped` for a file ADEA cannot read
 * as plain block YAML (it is left untouched) or cannot write.
 */
export function ensureAnthropicBinding(file: string): BindingResult {
  try {
    if (!existsSync(file)) {
      mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
      writeFileSync(file, ['bindings:', ...anthropicEntry('  '), ''].join('\n'), { mode: 0o600 })
      return 'added'
    }
    const text = readFileSync(file, 'utf8')
    const lines = text.split(/\r?\n/)
    const at = lines.findIndex((line) => /^bindings:\s*(#.*)?$/.test(line))
    if (at < 0) {
      // No bindings yet. A top-level `bindings:` with a flow value ({}, [..]) is not ours to read.
      if (lines.some((line) => /^bindings\s*:/.test(line))) return 'skipped'
      const head = text === '' || text.endsWith('\n') ? text : `${text}\n`
      writeFileSync(file, `${head}bindings:\n${anthropicEntry('  ').join('\n')}\n`)
      return 'added'
    }
    // The block's entries: the indented lines after `bindings:` up to the next top-level key.
    let end = at + 1
    while (end < lines.length && (lines[end] === '' || /^[\s#]/.test(lines[end]!))) end++
    const block = lines.slice(at + 1, end)
    const keyed = block.filter((line) => /^\s+[^\s#]/.test(line))
    const indent = keyed[0]?.match(/^(\s+)/)?.[1] ?? '  '
    if (
      keyed.some(
        (line) => line.startsWith(indent) && /^anthropic\s*:/.test(line.slice(indent.length))
      )
    )
      return 'present'
    if (indent.includes('\t')) return 'skipped'
    lines.splice(at + 1, 0, ...anthropicEntry(indent))
    writeFileSync(file, lines.join('\n'))
    return 'added'
  } catch {
    return 'skipped'
  }
}
