// Agent sign-in inside a sandbox (Dec 11 feedback: Claude's `/login` failed with HTTP 401). The
// sandbox's proxy refuses to pass a provider's token on ("OAuth refresh denied (no authorizing
// binding)") until the person's `sbx` has approved that provider's credential. `sbx` asks for the
// approval only on an interactive run; ADEA creates sandboxes with no one to answer, so the
// credential was always withheld. Andrew chose (Dec 11) that ADEA adds the approval itself, for
// Claude Code (`anthropic`) and then Codex (`openai`): an entry under `bindings` in sbx's
// credentials.yaml. The file holds approvals, never secrets. An entry the person already has is
// theirs and is left exactly as it is. Verified on omarchy: with the anthropic entry the create
// warning is gone and the proxy passes Claude's sign-in on.
import { accessSync, constants, existsSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

import { writeFileDurably } from '../../../durable-file'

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
 * The hosts each agent's sign-in reaches, by sbx service: the built-in service's domains, and the
 * host its subscription token is refreshed at (platform.claude.com for Claude Code,
 * auth.openai.com for Codex).
 */
const SIGN_IN_DOMAINS = {
  anthropic: [
    'api.anthropic.com',
    'console.anthropic.com',
    'claude.ai',
    'platform.claude.com',
    'mcp-proxy.anthropic.com',
  ],
  openai: ['api.openai.com', 'openai.com', 'auth.openai.com', 'chatgpt.com', 'www.chatgpt.com'],
} as const satisfies Record<string, readonly string[]>

export type SignInService = keyof typeof SIGN_IN_DOMAINS

/** The sbx service whose sign-in each of Docker's agent kits uses. */
const KIT_SERVICES: ReadonlyArray<readonly [RegExp, SignInService]> = [
  [/^docker\.io\/sbx\/claude-mixin(?::|@|$)/, 'anthropic'],
  [/^docker\.io\/sbx\/codex-mixin(?::|@|$)/, 'openai'],
]

/** The services the chosen kits sign in with, in kit order, each once. */
export function signInServices(kits: readonly string[]): SignInService[] {
  const services = kits.flatMap((kit) =>
    KIT_SERVICES.filter(([pattern]) => pattern.test(kit)).map(([, service]) => service)
  )
  return [...new Set(services)]
}

function entry(service: SignInService, indent: string): string[] {
  const list = `[${SIGN_IN_DOMAINS[service].join(', ')}]`
  return [
    `${indent}${service}:`,
    `${indent}${indent}apiKey:`,
    `${indent}${indent}${indent}domains: ${list}`,
    `${indent}${indent}oauth:`,
    `${indent}${indent}${indent}domains: ${list}`,
  ]
}

/**
 * Replaces the person's own file whole, so a full disk or a crash never leaves it cut off. It
 * stays where a link points, keeps its mode, and a file they made read-only is refused.
 */
function replace(file: string, text: string): void {
  const target = realpathSync(file)
  accessSync(target, constants.W_OK)
  writeFileDurably(target, text, { mode: statSync(target).mode & 0o777 })
}

export type BindingResult = 'added' | 'present' | 'skipped'

/** Adds the anthropic approval to `file` when it has none (`ensureBinding`). */
export function ensureAnthropicBinding(file: string): BindingResult {
  return ensureBinding(file, 'anthropic')
}

/**
 * Adds `service`'s approval to `file` when it has none. `skipped` for a file ADEA cannot read as
 * plain block YAML (it is left untouched) or cannot write.
 */
export function ensureBinding(file: string, service: SignInService): BindingResult {
  try {
    if (!existsSync(file)) {
      writeFileDurably(file, ['bindings:', ...entry(service, '  '), ''].join('\n'))
      return 'added'
    }
    const text = readFileSync(file, 'utf8')
    const lines = text.split(/\r?\n/)
    const at = lines.findIndex((line) => /^bindings:\s*(#.*)?$/.test(line))
    if (at < 0) {
      // No bindings yet. A top-level `bindings:` with a flow value ({}, [..]) is not ours to read.
      if (lines.some((line) => /^(["']?)bindings\1\s*:/.test(line))) return 'skipped'
      // `{}` is how an empty file is written; a key after any other flow document breaks it.
      const empty = /^\{\s*\}$/.test(text.trim())
      if (!empty && lines.some((line) => /^[{[]/.test(line))) return 'skipped'
      const head = empty || text === '' ? '' : text.endsWith('\n') ? text : `${text}\n`
      replace(file, `${head}bindings:\n${entry(service, '  ').join('\n')}\n`)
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
        (line) =>
          line.startsWith(indent) &&
          line
            .slice(indent.length)
            .replace(/^(["'])(.*?)\1/, '$2')
            .startsWith(`${service}:`)
      )
    )
      return 'present'
    if (indent.includes('\t')) return 'skipped'
    lines.splice(at + 1, 0, ...entry(service, indent))
    replace(file, lines.join('\n'))
    return 'added'
  } catch {
    return 'skipped'
  }
}
