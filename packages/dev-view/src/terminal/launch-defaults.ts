// The person's harness launch defaults (Settings › Harnesses › Launch defaults) applied to an agent
// command typed in the ADEA terminal view, and to the launch menu's commands. The host resolves
// what each family adds (`dev.harness.launchDefaults`: fullscreen, skip permission prompts, extra
// flags); this only places those words into the command line the person typed, so `agy` runs as
// `agy --dangerously-skip-permissions` exactly as a launch from a button would.
import type { DevCommand, DevReply, HarnessLaunchDefaults, Scope } from '@adea-ai/types/dev-runtime'
import { devOperationMetadataFor_dev_harness_launchDefaults } from '@adea-ai/types/dev-runtime-operation-metadata'

import { buildDevCommandFromMetadata } from '../browser/command-core'
import { agentOfCommandName, harnessCommandName } from './agents'
import { shellKindOf } from './shell-fallback'
import { shellBasename } from './terminal-shells'

/** What a launch of one family adds: argv words, and variables set before the command. */
export type LaunchAdditions = Readonly<{
  args: readonly string[]
  env: readonly Readonly<{ name: string; value: string }>[]
}>

/** Family id to what its launches add. Empty when nothing is on (or the host could not answer). */
export type LaunchAdditionsTable = ReadonlyMap<string, LaunchAdditions>

export const NO_LAUNCH_ADDITIONS: LaunchAdditionsTable = new Map()

export function launchAdditionsTable(defaults: HarnessLaunchDefaults): LaunchAdditionsTable {
  return new Map(
    defaults.families.map((entry) => [entry.family, { args: entry.args, env: entry.env }])
  )
}

/** Reads the launch defaults; undefined when the host cannot answer (then nothing is added). */
export async function readLaunchDefaults(options: {
  execute: (command: DevCommand) => Promise<DevReply>
  scope: Scope
}): Promise<HarnessLaunchDefaults | undefined> {
  try {
    const reply = await options.execute(
      buildDevCommandFromMetadata(devOperationMetadataFor_dev_harness_launchDefaults, {
        scope: options.scope,
        body: {},
      })
    )
    return reply.ok ? (reply.value as HarnessLaunchDefaults) : undefined
  } catch {
    return undefined
  }
}

const PLAIN_WORD = /^[\w@%+=:,./-]+$/

/** A word as the shell (PowerShell, or bash, zsh and fish) reads it back: bare when safe, quoted otherwise. */
function quoteWord(word: string, powershell: boolean): string {
  if (PLAIN_WORD.test(word)) return word
  return powershell
    ? `'${word.replaceAll("'", "''")}'`
    : `'${word.replace(/'|\\(?=[\\']|$)/g, (char) => `'\\${char}'`)}'`
}

/** Splits additions into groups: a flag with the value that follows it, or a lone word. */
function groups(args: readonly string[]): string[][] {
  const out: string[][] = []
  for (let index = 0; index < args.length; index++) {
    const word = args[index]!
    const next = args[index + 1]
    if (word.startsWith('-') && next !== undefined && !next.startsWith('-')) {
      out.push([word, next])
      index++
    } else out.push([word])
  }
  return out
}

/** Flags that can repeat with different values (Codex `-c key=value`): only an exact pair dedupes. */
const REPEATABLE_FLAGS = new Set(['-c', '--config'])

/** Whether the person already typed this group (or the same flag with their own value). */
function alreadyTyped(group: readonly string[], typed: readonly string[]): boolean {
  const flag = group[0]!
  const ownValue = typed.some((word) => word === flag || word.startsWith(`${flag}=`))
  if (group.length === 1 || !REPEATABLE_FLAGS.has(flag)) return ownValue
  return typed.some((word, index) => word === flag && typed[index + 1] === group[1])
}

/** One shell word at a time from the start of a line, with where each ends. */
function leadingWords(line: string): { word: string; end: number }[] {
  const words: { word: string; end: number }[] = []
  let index = 0
  while (index < line.length) {
    while (line[index] === ' ' || line[index] === '\t') index++
    if (index >= line.length) break
    let word = ''
    let quote: string | undefined
    while (index < line.length) {
      const char = line[index]!
      if (quote) {
        if (char === quote) quote = undefined
        else word += char
      } else if (char === '"' || char === "'") quote = char
      else if (char === ' ' || char === '\t') break
      else word += char
      index++
    }
    words.push({ word, end: index })
  }
  return words
}

/**
 * The command line with the launch defaults of the agent it starts, or the line as it was. Only a
 * plain start of a known agent is changed: an optional `NAME=value` prefix, the agent's own
 * command, then nothing, flags, or a quoted prompt. A subcommand (`claude update`, `codex resume`),
 * a runner (`npx claude`), several lines, or any shell operator leaves the line alone, since the
 * flags might not apply there. Flags the person typed themselves win over the defaults.
 * `shell` names the shell that reads the line. PowerShell has no `env`, so a variable is set before
 * the command there; cmd.exe has neither that nor single quotes, so it gets the plain flags only.
 */
export function withLaunchDefaults(
  line: string,
  table: LaunchAdditionsTable,
  shell?: string
): string {
  const powershell = shell !== undefined && shellKindOf(shell) === 'pwsh'
  const cmd = shell !== undefined && shellBasename(shell) === 'cmd'
  if (table.size === 0 || line.includes('\n')) return line
  // Operators, substitutions and redirections: what runs is not just this one agent.
  if (/[;&|<>`]|\$\(/.test(line)) return line
  const words = leadingWords(line)
  let index = 0
  while (index < words.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[index]!.word)) index++
  const program = words[index]
  if (!program) return line
  const agent = agentOfCommandName(program.word.split('/').pop() ?? '')
  if (!agent) return line
  const additions = table.get(agent.id)
  if (!additions) return line
  const rest = line.slice(program.end)
  const next = rest.trimStart()
  // A bare word after the command is a subcommand (or a prompt the CLI reads as one).
  if (next !== '' && !next.startsWith('-') && !next.startsWith('"') && !next.startsWith("'"))
    return line
  const typed = words.map((entry) => entry.word)
  const args = groups(additions.args)
    .filter(
      (group) =>
        !alreadyTyped(group, typed) && (!cmd || group.every((word) => PLAIN_WORD.test(word)))
    )
    .flat()
  const assigned = new Set(typed.slice(0, index).map((word) => word.split('=')[0]))
  const env = cmd ? [] : additions.env.filter((variable) => !assigned.has(variable.name))
  if (args.length === 0 && env.length === 0) return line
  const head = line.slice(0, program.end)
  const leading = head.length - head.trimStart().length
  const envPrefix = powershell
    ? env
        .map((variable) => `$env:${variable.name}='${variable.value.replaceAll("'", "''")}'; `)
        .join('')
    : env.length > 0
      ? `env ${env.map((variable) => `${variable.name}=${quoteWord(variable.value, false)}`).join(' ')} `
      : ''
  return `${head.slice(0, leading)}${envPrefix}${head.slice(leading)}${args.map((arg) => ` ${quoteWord(arg, powershell)}`).join('')}${rest}`
}

/**
 * The command that starts a harness family in a shell, with the person's launch defaults
 * (fullscreen TUI, skip permission prompts, extra flags) as the host resolved them. `executable`
 * is the harness's own file, for one the shell cannot find by name.
 */
export function harnessCommand(
  id: string,
  additions: LaunchAdditionsTable = NO_LAUNCH_ADDITIONS,
  shell?: string,
  executable?: string
): string | undefined {
  const base = harnessCommandName(id)
  if (base === undefined) return undefined
  const line = withLaunchDefaults(base, additions, shell)
  if (executable === undefined) return line
  // PowerShell reads a quoted path as text, not as a command.
  const powershell = shell !== undefined && shellKindOf(shell) === 'pwsh'
  if (powershell && !PLAIN_WORD.test(executable)) return line
  return line
    .split(' ')
    .map((word) => (word === base ? quoteWord(executable, powershell) : word))
    .join(' ')
}
