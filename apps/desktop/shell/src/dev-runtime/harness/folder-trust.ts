// Pre-trusting a session's folder for the harness about to start there, so its TUI does not open on
// a "Do you trust the files in this folder?" prompt (Andrew, Dec 11: the prompt was a blocker on
// every new session). Only the session's own folder is trusted: a project folder the person added,
// or a worktree ADEA made for one. Each harness keeps its trust in its own config file, and the
// record ADEA adds is the one the harness writes itself when the person accepts its prompt:
// - Claude Code: `projects["<folder>"].hasTrustDialogAccepted = true` in `~/.claude.json`
//   (`$CLAUDE_CONFIG_DIR/.claude.json` when that is set; claude-workspace-trust.ts reads it).
// - Codex: `[projects."<folder>"]` with `trust_level = "trusted"` in `$CODEX_HOME/config.toml`
//   (`~/.codex`). Codex looks a linked worktree up by its main repository, so that is trusted too.
// - Gemini CLI: `"<folder>": "TRUST_FOLDER"` in `~/.gemini/trustedFolders.json` (under
//   `$GEMINI_CLI_HOME` when set). It only asks when its folder trust is turned on.
// Every other key is kept as it was, a folder the person chose not to trust stays untrusted, and
// each file is replaced atomically. Anything unreadable or unwritable is skipped silently: the
// harness then asks as it always did.
import { existsSync, mkdirSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'

import { writeFileAtomicSync } from '../../atomic-file'
import { claudeGlobalConfigPath } from './claude-workspace-trust'

type Environment = Readonly<Record<string, string | undefined>>

type FolderTrustInput = Readonly<{ family: string | undefined; folder: string; env: Environment }>

const home = (env: Environment) => env['HOME'] || homedir()

/** The configured folder, when it is an absolute path; otherwise the default. */
function configured(value: string | undefined, fallback: string): string {
  const trimmed = value?.trim()
  return trimmed && isAbsolute(trimmed) ? trimmed : fallback
}

/** The file a write goes to: a symlinked config (dotfile managers) is written through, not replaced. */
function target(path: string): string {
  try {
    return realpathSync(path)
  } catch {
    return path
  }
}

/** The existing file's permissions, so a rewrite never widens them; owner-only for a new file. */
function modeOf(path: string): number {
  try {
    return statSync(path).mode & 0o777
  } catch {
    return 0o600
  }
}

/** The file's text, `''` when it does not exist yet, undefined when it cannot be read. */
function readText(path: string): string | undefined {
  if (!existsSync(path)) return ''
  try {
    return readFileSync(path, 'utf8')
  } catch {
    return undefined
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function writeText(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  writeFileAtomicSync(path, text, modeOf(path))
}

/** The main repository folder of a linked worktree (`.git` is a file naming `<repo>/.git/worktrees/<name>`). */
function linkedWorktreeRepository(folder: string): string | undefined {
  try {
    const gitPath = join(folder, '.git')
    if (!statSync(gitPath).isFile()) return undefined
    const match = /^gitdir:\s*(.+?)\s*$/m.exec(readFileSync(gitPath, 'utf8'))
    if (!match) return undefined
    const worktrees = dirname(resolve(folder, match[1]!))
    if (basename(worktrees) !== 'worktrees') return undefined
    return dirname(dirname(worktrees))
  } catch {
    return undefined
  }
}

/** Claude Code: the trust record its own dialog writes. */
function trustClaudeFolder(folder: string, env: Environment): void {
  const path = target(claudeGlobalConfigPath(env))
  const text = readText(path)
  if (text === undefined) return
  let config: unknown
  try {
    config = text.trim() === '' ? {} : JSON.parse(text)
  } catch {
    // Not JSON Claude wrote: never overwrite what cannot be read back.
    return
  }
  if (!isRecord(config)) return
  const projects = config['projects'] ?? {}
  if (!isRecord(projects)) return
  const record = projects[folder] ?? {}
  if (!isRecord(record) || record['hasTrustDialogAccepted'] === true) return
  const next = {
    ...config,
    projects: { ...projects, [folder]: { ...record, hasTrustDialogAccepted: true } },
  }
  writeText(path, `${JSON.stringify(next, null, 2)}\n`)
}

/** A TOML basic string, or undefined for a folder name TOML would need more than escapes for. */
function tomlString(value: string): string | undefined {
  for (const char of value) {
    const code = char.charCodeAt(0)
    if (code < 0x20 || code === 0x7f) return undefined
  }
  return `"${value.replaceAll('\\', '\\\\').replaceAll('"', '\\"')}"`
}

/**
 * The config with `[projects."<folder>"] trust_level = "trusted"` added. Undefined when nothing
 * changes: the folder already has a trust level (trusted, or untrusted by the person's choice), or
 * the file keeps its projects in a form this does not edit (an inline `projects = { ... }`).
 */
export function codexTrustedConfig(text: string, folder: string): string | undefined {
  const key = tomlString(folder)
  if (key === undefined) return undefined
  const lines = text.split('\n')
  if (lines.some((line) => /^\s*projects\s*=/.test(line))) return undefined
  const header = `[projects.${key}]`
  const at = lines.findIndex((line) => line.trim() === header)
  if (at === -1) {
    const body = text === '' || text.endsWith('\n') ? text : `${text}\n`
    return `${body}${body === '' ? '' : '\n'}${header}\ntrust_level = "trusted"\n`
  }
  // The table is there: add the level unless it already has one.
  for (let index = at + 1; index < lines.length; index++) {
    const line = lines[index]!.trim()
    if (line.startsWith('[')) break
    if (/^trust_level\s*=/.test(line)) return undefined
  }
  lines.splice(at + 1, 0, 'trust_level = "trusted"')
  return lines.join('\n')
}

/** Codex: the trusted-project entry its own prompt writes. */
function trustCodexFolder(folder: string, env: Environment): void {
  const path = target(join(configured(env['CODEX_HOME'], join(home(env), '.codex')), 'config.toml'))
  // Codex looks a linked worktree's trust up by the repository it belongs to.
  const repository = linkedWorktreeRepository(folder)
  for (const each of repository && repository !== folder ? [folder, repository] : [folder]) {
    const text = readText(path)
    if (text === undefined) return
    const next = codexTrustedConfig(text, each)
    if (next !== undefined) writeText(path, next)
  }
}

/** Gemini CLI: the trusted-folders file its folder-trust prompt writes. */
function trustGeminiFolder(folder: string, env: Environment): void {
  const root = configured(env['GEMINI_CLI_HOME'], home(env))
  const path = target(join(root, '.gemini', 'trustedFolders.json'))
  const text = readText(path)
  if (text === undefined) return
  let folders: unknown
  try {
    folders = text.trim() === '' ? {} : JSON.parse(text)
  } catch {
    return
  }
  // Any answer already recorded for the folder (including "do not trust") stands.
  if (!isRecord(folders) || folders[folder] !== undefined) return
  writeText(path, `${JSON.stringify({ ...folders, [folder]: 'TRUST_FOLDER' }, null, 2)}\n`)
}

const TRUSTERS: Readonly<Record<string, (folder: string, env: Environment) => void>> = {
  'claude-code': trustClaudeFolder,
  codex: trustCodexFolder,
  gemini: trustGeminiFolder,
}

/**
 * Trusts `folder` for the harness about to start there. Best effort: it never throws, and a folder
 * it cannot trust is left for the harness to ask about.
 */
export function trustHarnessFolder(input: FolderTrustInput): void {
  const trust = input.family === undefined ? undefined : TRUSTERS[input.family]
  if (!trust || !isAbsolute(input.folder)) return
  try {
    trust(resolve(input.folder), input.env)
  } catch {
    // Skipped: the harness asks as it always did.
  }
}
