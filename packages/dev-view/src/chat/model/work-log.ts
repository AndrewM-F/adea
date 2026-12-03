// What an agent's tool calls were, in words: the kind of each call (a command, a read, an edit, a
// web search, ...), the title its line carries ("Ran `bun test`", "Read src/a.ts +2 more", "Edited
// a.ts +12 -3"), the one sentence a run of calls folds into ("Explored 4 files, ran 2 commands")
// and the line a whole turn folds into ("Worked for 2m 14s"). Framework-free, so the Agent view
// and the Dev chat draw the same words from the same calls.
//
// The kind is read from the call's name and the shape of its input, never from its output: a
// harness names its tools in its own way (`Bash`, `shell`, `exec_command`, an ACP title such as
// "`bun test`"), but the input a command, a read or an edit takes looks the same everywhere.
// A call this module cannot place is a plain `tool`, titled with its own name.
//
// Ported from bb (https://github.com/get-bb/bb) `packages/thread-view`: `timeline-row-title.ts`
// (per-kind titles), `timeline-view.ts` (summary counts and phrases), `format-helpers.ts`
// (plural, durations) and `file-change-summary.ts` (diff stats); Copyright (c) 2026 Michael Yong,
// MIT License. And from T3 Code (https://github.com/pingdotgg/t3code)
// `packages/client-runtime/src/work-log/presentation.ts` (group actions, failure-aware summaries)
// and `packages/shared/src/toolActivity.ts` (the classifier and its input keys); Copyright (c) 2026
// T3 Tools Inc., MIT License. Their types are replaced with Adea's call shape; see NOTICE.

/** What a call did, as far as its name and input say. */
export type ToolKind =
  | 'command'
  | 'read'
  | 'search'
  | 'list'
  | 'edit'
  | 'web-search'
  | 'web-fetch'
  | 'plan'
  | 'subagent'
  | 'mcp'
  | 'image'
  | 'question'
  | 'think'
  | 'tool'

export type FileChangeAction = 'created' | 'wrote' | 'edited' | 'deleted' | 'renamed'

export type PlanStepState = 'pending' | 'active' | 'complete'

export type ToolCallFacts = Readonly<{
  kind: ToolKind
  /** The tool's own name, as the producer sent it. */
  name?: string
  /** A command's command line. */
  command?: string
  /** A command that only reads: `cat`, `rg`, `ls`. It is counted as exploring, not running. */
  intent?: 'read' | 'search' | 'list'
  /** The files the call names, in its order. */
  paths: readonly string[]
  /** A search's pattern or a web search's query. */
  query?: string
  /** A file search's glob. */
  glob?: string
  /** Where a search looked. */
  target?: string
  /** A fetched address. */
  url?: string
  /** An edit: what it did to its file, its line counts when the input says, and a unified diff. */
  change?: Readonly<{
    action: FileChangeAction
    additions?: number
    deletions?: number
    patch?: string
  }>
  /** A plan or todo update. */
  plan?: Readonly<{
    steps: readonly Readonly<{ label: string; state: PlanStepState }>[]
    done: number
    total: number
    current?: string
  }>
  /** A subagent's name and the task it was given. */
  agent?: string
  task?: string
  /** An MCP tool's server and tool. */
  server?: string
  tool?: string
}>

/** Where a call stands, in the words a title needs. `stopped`: it started and never finished. */
export type WorkStepStatus =
  | 'pending'
  | 'running'
  | 'completed'
  | 'failed'
  | 'cancelled'
  | 'stopped'

/**
 * A title in parts, so a renderer can set the subject in code: `verb` and `subject` read as one
 * phrase ("Ran" `bun test`), `suffix` follows ("+2 more", "+12 -3"). `text` is the whole as plain
 * text, for a label or an accessible name.
 */
export type WorkTitle = Readonly<{
  verb: string
  subject?: string
  /** The subject is code (a command, a pattern, a path). */
  code?: boolean
  suffix?: string
  text: string
}>

type JsonRecord = Readonly<Record<string, unknown>>

const asRecord = (value: unknown): JsonRecord | undefined =>
  value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as JsonRecord)
    : undefined

function trimmed(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const text = value.trim()
  return text.length > 0 ? text : undefined
}

function firstString(record: JsonRecord | undefined, keys: readonly string[]): string | undefined {
  if (!record) return undefined
  for (const key of keys) {
    const value = trimmed(record[key])
    if (value) return value
  }
  return undefined
}

/** A string, or the words of a string array joined (`["git", "status"]`). */
function commandValue(value: unknown): string | undefined {
  const direct = trimmed(value)
  if (direct) return direct
  if (!Array.isArray(value)) return undefined
  const parts = value.map(trimmed).filter((part): part is string => part !== undefined)
  if (parts.length === 0) return undefined
  // `["bash", "-lc", "bun test"]`: the shell wrapper is not the command.
  if (parts.length === 3 && /^(?:ba|z|)sh$/u.test(parts[0]!) && /^-\w*c$/u.test(parts[1]!))
    return parts[2]
  return parts.join(' ')
}

/**
 * The call's input as a value. The chat holds it as redacted JSON text, which a cut can leave
 * unparseable; then the fields a classifier needs are read one by one from the text.
 */
export function parseCallInput(text: string | undefined): unknown {
  if (text === undefined) return undefined
  try {
    return JSON.parse(text) as unknown
  } catch {
    const fields: Record<string, unknown> = {}
    for (const match of text.matchAll(/"([A-Za-z_]+)"\s*:\s*"((?:[^"\\]|\\.)*)"/gu)) {
      try {
        fields[match[1]!] ??= JSON.parse(`"${match[2]!}"`) as string
      } catch {
        // A string cut inside an escape is skipped.
      }
    }
    return Object.keys(fields).length > 0 ? fields : text
  }
}

/** A tool name as one lowercase token: `Read`, `read_file` and `read-file` are all `readfile`. */
function nameToken(name: string | undefined): string {
  return (name ?? '').replace(/[^A-Za-z0-9]/gu, '').toLowerCase()
}

const PATH_KEYS = [
  'file_path',
  'filePath',
  'path',
  'relativePath',
  'filename',
  'fileName',
  'notebook_path',
  'absolute_path',
  'newPath',
  'oldPath',
] as const

/** Up to eight distinct paths, looked for where tools put them (T3 `collectToolFilePaths`). */
function collectPaths(value: unknown, paths: string[], depth = 0): void {
  if (depth > 4 || paths.length >= 8) return
  if (Array.isArray(value)) {
    for (const entry of value) collectPaths(entry, paths, depth + 1)
    return
  }
  const record = asRecord(value)
  if (!record) return
  for (const key of PATH_KEYS) {
    const candidate = trimmed(record[key])
    if (candidate && !paths.includes(candidate) && paths.length < 8) paths.push(candidate)
  }
  for (const key of ['paths', 'files', 'file_paths']) {
    const list = record[key]
    if (Array.isArray(list))
      for (const entry of list) {
        const candidate = trimmed(entry)
        if (candidate && !paths.includes(candidate) && paths.length < 8) paths.push(candidate)
        else collectPaths(entry, paths, depth + 1)
      }
  }
  for (const key of ['locations', 'input', 'changes', 'edits'])
    collectPaths(record[key], paths, depth + 1)
}

const SEARCH_QUERY_KEYS = ['pattern', 'query', 'searchTerm', 'regex', 'grep', 'needle', 'q']
const SEARCH_GLOB_KEYS = ['glob', 'globPattern', 'glob_pattern', 'include', 'filePattern']
const SEARCH_TARGET_KEYS = [
  'path',
  'target_directory',
  'targetDirectory',
  'directory',
  'cwd',
  'root',
]

const IMAGE_PATH = /\.(?:png|jpe?g|gif|webp|bmp|svg|avif|heic)$/iu

const READ_NAMES = new Set([
  'read',
  'readfile',
  'view',
  'viewfile',
  'open',
  'openfile',
  'cat',
  'readmanyfiles',
  'notebookread',
])
const SEARCH_NAMES = new Set([
  'grep',
  'rg',
  'ripgrep',
  'search',
  'searchfiles',
  'codesearch',
  'codebasesearch',
  'grepsearch',
  'searchcode',
])
const LIST_NAMES = new Set([
  'glob',
  'find',
  'findfiles',
  'ls',
  'list',
  'listdir',
  'listfiles',
  'listdirectory',
  'filesearch',
])
const COMMAND_NAMES = new Set([
  'bash',
  'shell',
  'terminal',
  'exec',
  'execcommand',
  'runcommand',
  'runterminalcmd',
  'run',
  'localshell',
  'command',
  'sh',
  'powershell',
  'runshellcommand',
])
const EDIT_NAMES: Readonly<Record<string, FileChangeAction>> = {
  edit: 'edited',
  editfile: 'edited',
  multiedit: 'edited',
  strreplace: 'edited',
  strreplaceeditor: 'edited',
  strreplacebasededittool: 'edited',
  replace: 'edited',
  applypatch: 'edited',
  patch: 'edited',
  notebookedit: 'edited',
  write: 'wrote',
  writefile: 'wrote',
  create: 'created',
  createfile: 'created',
  delete: 'deleted',
  deletefile: 'deleted',
  remove: 'deleted',
  move: 'renamed',
  rename: 'renamed',
  movefile: 'renamed',
}
const WEB_FETCH_NAMES = new Set(['webfetch', 'fetch', 'fetchurl', 'browse', 'readurl', 'urlfetch'])
const WEB_SEARCH_NAMES = new Set([
  'websearch',
  'googlesearch',
  'searchweb',
  'internetsearch',
  'bravesearch',
])
const PLAN_NAMES = new Set([
  'todowrite',
  'todoread',
  'updateplan',
  'updatetodos',
  'todo',
  'todos',
  'plan',
  'writetodos',
])
const SUBAGENT_NAMES = new Set([
  'task',
  'agent',
  'subagent',
  'delegate',
  'spawnagent',
  'dispatchagent',
  'runsubagent',
])
const QUESTION_NAMES = new Set([
  'askuserquestion',
  'askquestion',
  'question',
  'requestuserinput',
  'askuser',
])
const THINK_NAMES = new Set(['think', 'thinking', 'sequentialthinking'])
const IMAGE_NAMES = new Set([
  'viewimage',
  'image',
  'screenshot',
  'readimage',
  'takescreenshot',
  'imagegen',
  'generateimage',
])

// ---- Shell commands that only read (bb `timeline-activity-intents.ts`, simplified) ----

const READ_COMMANDS = new Set(['cat', 'nl', 'head', 'tail', 'less', 'more', 'bat', 'wc'])
const SEARCH_COMMANDS = new Set(['rg', 'grep', 'egrep', 'ag', 'ack', 'git-grep'])
const LIST_COMMANDS = new Set(['ls', 'find', 'fd', 'tree'])

type CommandIntent = Readonly<{
  intent: 'read' | 'search' | 'list'
  paths: string[]
  query?: string
  target?: string
}>

/** Splits a command line into words, keeping quoted words whole. */
function shellWords(segment: string): string[] {
  const words: string[] = []
  for (const match of segment.matchAll(/"((?:[^"\\]|\\.)*)"|'([^']*)'|(\S+)/gu))
    words.push(match[1] ?? match[2] ?? match[3] ?? '')
  return words
}

/**
 * What a command line does when every part of it only reads: `cat a.ts`, `rg foo src | head`,
 * `cd app && ls`. A write, a redirect or any other program makes it a command.
 */
export function commandIntent(command: string): CommandIntent | undefined {
  if (/[<>]|\$\(|`/u.test(command)) return undefined
  const segments = command
    .split(/&&|\|\||;|\|/u)
    .map((segment) => segment.trim())
    .filter(Boolean)
  let found: CommandIntent | undefined
  for (const [index, segment] of segments.entries()) {
    const words = shellWords(segment)
    let head = words[0]
    if (!head) return undefined
    if (head === 'cd') continue
    if (head === 'git' && words[1] === 'grep') head = 'git-grep'
    const args = words.slice(head === 'git-grep' ? 2 : 1).filter((word) => !word.startsWith('-'))
    // A pager or counter reading the previous part's output adds nothing.
    if (index > 0 && READ_COMMANDS.has(head) && args.every((arg) => /^\d+$/u.test(arg))) continue
    if (head === 'sed' && words.includes('-n')) {
      found ??= { intent: 'read', paths: args.slice(1) }
      continue
    }
    if (READ_COMMANDS.has(head)) {
      found ??= {
        intent: 'read',
        paths: args.filter((arg) => !/^\d+$/u.test(arg)),
      }
      continue
    }
    if (SEARCH_COMMANDS.has(head)) {
      const [query, ...rest] = args
      found ??= { intent: 'search', paths: [], query, target: rest[0] }
      continue
    }
    if (LIST_COMMANDS.has(head)) {
      found ??= { intent: 'list', paths: [], target: args[0] }
      continue
    }
    return undefined
  }
  return found
}

// ---- Edit statistics ----

const lines = (text: string): string[] =>
  text.length === 0 ? [] : text.replace(/\n$/u, '').split('\n')

/** Longest-common-subsequence line diff, for the changed middle of an edit (small by then). */
function lineOps(
  old: readonly string[],
  next: readonly string[]
): readonly (readonly [' ' | '-' | '+', string])[] {
  // A big replacement is drawn as all removed, then all added, rather than paying for the table.
  if (old.length * next.length > 250_000)
    return [...old.map((line) => ['-', line] as const), ...next.map((line) => ['+', line] as const)]
  const width = next.length + 1
  const table = new Uint32Array((old.length + 1) * width)
  for (let i = old.length - 1; i >= 0; i -= 1)
    for (let j = next.length - 1; j >= 0; j -= 1)
      table[i * width + j] =
        old[i] === next[j]
          ? table[(i + 1) * width + j + 1]! + 1
          : Math.max(table[(i + 1) * width + j]!, table[i * width + j + 1]!)
  const ops: (readonly [' ' | '-' | '+', string])[] = []
  let i = 0
  let j = 0
  while (i < old.length || j < next.length) {
    if (i < old.length && j < next.length && old[i] === next[j]) {
      ops.push([' ', old[i]!])
      i += 1
      j += 1
    } else if (
      j < next.length &&
      (i >= old.length || table[i * width + j + 1]! >= table[(i + 1) * width + j]!)
    ) {
      ops.push(['+', next[j]!])
      j += 1
    } else {
      ops.push(['-', old[i]!])
      i += 1
    }
  }
  return ops
}

/**
 * One hunk for one replacement: the lines both sides share at the start and end are left out but
 * for three of context, and the middle is diffed line by line, so changing one line in a block
 * counts +1 -1, not the whole block.
 */
function replacementHunk(before: string, after: string): string[] {
  const old = lines(before)
  const next = lines(after)
  let start = 0
  while (start < old.length && start < next.length && old[start] === next[start]) start += 1
  let end = 0
  while (
    end < old.length - start &&
    end < next.length - start &&
    old[old.length - 1 - end] === next[next.length - 1 - end]
  )
    end += 1
  const lead = old.slice(Math.max(0, start - 3), start)
  const trail = old.slice(old.length - end, old.length - end + 3)
  const ops = lineOps(old.slice(start, old.length - end), next.slice(start, next.length - end))
  const oldCount = lead.length + trail.length + ops.filter(([op]) => op !== '+').length
  const newCount = lead.length + trail.length + ops.filter(([op]) => op !== '-').length
  const at = start - lead.length + 1
  return [
    `@@ -${at},${oldCount} +${at},${newCount} @@`,
    ...lead.map((line) => ` ${line}`),
    ...ops.map(([op, line]) => `${op}${line}`),
    ...trail.map((line) => ` ${line}`),
  ]
}

/** A unified diff of an edit's replacements, for the shared diff block. */
function replacementPatch(path: string, pairs: readonly (readonly [string, string])[]): string {
  return [
    `--- a/${path}`,
    `+++ b/${path}`,
    ...pairs.flatMap(([before, after]) => replacementHunk(before, after)),
  ].join('\n')
}

/**
 * Lines a patch adds and removes, its metadata left out (bb `file-change-summary.ts`): a unified
 * diff's `---`/`+++` headers and Codex's `*** Begin Patch` envelope are not lines of the file.
 */
export function patchStats(patch: string): Readonly<{ additions: number; deletions: number }> {
  let additions = 0
  let deletions = 0
  for (const line of patch.split('\n')) {
    if (line.startsWith('+++') || line.startsWith('---') || line.startsWith('***')) continue
    if (line.startsWith('+')) additions += 1
    else if (line.startsWith('-')) deletions += 1
  }
  return { additions, deletions }
}

/** The files a Codex `apply_patch` envelope names, and what it does to the first. */
function envelopeFiles(patch: string): {
  paths: string[]
  action: FileChangeAction
} {
  const paths: string[] = []
  let action: FileChangeAction | undefined
  for (const match of patch.matchAll(/^\*\*\* (Add|Update|Delete) File: (.+)$/gmu)) {
    paths.push(match[2]!.trim())
    action ??= match[1] === 'Add' ? 'created' : match[1] === 'Delete' ? 'deleted' : 'edited'
  }
  if (/^\*\*\* Move to: /mu.test(patch)) action = 'renamed'
  for (const match of patch.matchAll(/^\+\+\+ (?:b\/)?(.+)$/gmu))
    if (match[1] !== '/dev/null' && !paths.includes(match[1]!.trim())) paths.push(match[1]!.trim())
  return { paths, action: action ?? 'edited' }
}

function editFacts(record: JsonRecord, token: string, paths: string[]) {
  const named = EDIT_NAMES[token]
  const path = paths[0] ?? 'file'
  const oldText = firstString(record, ['old_string', 'oldString', 'old_str', 'old_text', 'oldText'])
  const newText =
    record['new_string'] ?? record['newString'] ?? record['new_str'] ?? record['new_text']
  if (oldText !== undefined || typeof newText === 'string') {
    const pairs: [string, string][] = [[oldText ?? '', typeof newText === 'string' ? newText : '']]
    const patch = replacementPatch(path, pairs)
    return { action: named ?? 'edited', ...patchStats(patch), patch }
  }
  const edits = record['edits']
  if (Array.isArray(edits)) {
    const pairs = edits.flatMap((edit): [string, string][] => {
      const entry = asRecord(edit)
      if (!entry) return []
      const before = firstString(entry, ['old_string', 'oldString', 'old_str', 'old_text']) ?? ''
      const after =
        entry['new_string'] ?? entry['newString'] ?? entry['new_str'] ?? entry['new_text']
      return [[before, typeof after === 'string' ? after : '']]
    })
    if (pairs.length > 0) {
      const patch = replacementPatch(path, pairs)
      return { action: named ?? 'edited', ...patchStats(patch), patch }
    }
  }
  const patchText = firstString(record, ['patch', 'diff', 'input', 'unified_diff'])
  if (patchText && /^(?:\*\*\* Begin Patch|--- |diff --git|@@ )/mu.test(patchText)) {
    const envelope = envelopeFiles(patchText)
    for (const file of envelope.paths) if (!paths.includes(file)) paths.push(file)
    const unified = /^(?:--- |@@ )/mu.test(patchText) && !patchText.startsWith('*** Begin Patch')
    return {
      action: named === 'edited' || named === undefined ? envelope.action : named,
      ...patchStats(patchText),
      ...(unified ? { patch: patchText } : {}),
    }
  }
  const content = record['content'] ?? record['contents'] ?? record['file_text'] ?? record['text']
  if (typeof content === 'string') {
    const patch = replacementPatch(path, [['', content]])
    return {
      action: named ?? 'wrote',
      additions: lines(content).length,
      deletions: 0,
      patch,
    }
  }
  return named ? { action: named } : undefined
}

function planFacts(record: JsonRecord): ToolCallFacts['plan'] | undefined {
  const list = record['todos'] ?? record['plan'] ?? record['steps'] ?? record['items']
  if (!Array.isArray(list)) return undefined
  const steps = list.flatMap((item) => {
    const entry = asRecord(item)
    const label =
      firstString(entry, ['content', 'step', 'title', 'text', 'description', 'activeForm']) ??
      trimmed(item)
    if (!label) return []
    const status = (firstString(entry, ['status', 'state']) ?? '').toLowerCase()
    const state: PlanStepState = /complete|done|finished/u.test(status)
      ? 'complete'
      : /progress|active|running|doing/u.test(status)
        ? 'active'
        : 'pending'
    return [{ label, state }]
  })
  const done = steps.filter((step) => step.state === 'complete').length
  const current = steps.find((step) => step.state === 'active')?.label
  return {
    steps,
    done,
    total: steps.length,
    ...(current !== undefined ? { current } : {}),
  }
}

function hostPath(url: string): string {
  try {
    const parsed = new URL(url)
    const path = parsed.pathname === '/' ? '' : parsed.pathname
    return `${parsed.host}${path}`
  } catch {
    return url
  }
}

/** The input a call names to classify: its parsed JSON, or a plain string a legacy row carries. */
export type ToolCallDescription = Readonly<{
  name?: string
  /** The call's input: its JSON text as the chat holds it, or a value already parsed. */
  input?: unknown
  family?: 'tool' | 'subagent'
}>

/**
 * The kind of a call and the facts its title needs, from its name and its input's shape (bb
 * `mapWorkTitle` taxonomy, T3 `classifyToolActivity` and `toolGroupAction`).
 */
export function classifyToolCall(description: ToolCallDescription): ToolCallFacts {
  const name = trimmed(description.name)
  const input =
    typeof description.input === 'string' ? parseCallInput(description.input) : description.input
  const record: JsonRecord = asRecord(input) ?? {}
  const plainInput = typeof input === 'string' ? trimmed(input) : undefined
  const token = nameToken(name)
  const paths: string[] = []
  collectPaths(record, paths)
  const base = { ...(name !== undefined ? { name } : {}), paths }

  // An MCP tool says so in its name: `mcp__linear__create_issue`.
  const mcp = /^mcp__(.+?)__(.+)$/u.exec(name ?? '') ?? /^mcp[:/](.+?)[:/.](.+)$/u.exec(name ?? '')
  if (mcp) return { ...base, kind: 'mcp', server: mcp[1]!, tool: mcp[2]! }

  if (
    description.family === 'subagent' ||
    trimmed(record['subagent_type']) !== undefined ||
    (SUBAGENT_NAMES.has(token) &&
      (record['prompt'] !== undefined || record['description'] !== undefined))
  ) {
    const agent = firstString(record, ['subagent_type', 'agent', 'agent_name', 'name']) ?? name
    const task = firstString(record, ['description', 'task', 'prompt', 'title'])
    return {
      ...base,
      kind: 'subagent',
      ...(agent !== undefined ? { agent } : {}),
      ...(task !== undefined ? { task } : {}),
    }
  }

  const plan = planFacts(record)
  if (plan && (PLAN_NAMES.has(token) || Array.isArray(record['todos']) || token === '')) {
    return { ...base, kind: 'plan', plan }
  }
  if (PLAN_NAMES.has(token)) return { ...base, kind: 'plan', ...(plan ? { plan } : {}) }

  const rawCommand = record['command'] ?? record['cmd'] ?? record['commands']
  const commandArray = Array.isArray(rawCommand) ? rawCommand.map(trimmed) : undefined
  // Codex runs `apply_patch` as a command; it is an edit.
  if (commandArray?.[0] === 'apply_patch' && typeof commandArray[1] === 'string') {
    const change = editFacts({ patch: commandArray[1] }, 'applypatch', paths)
    if (change) return { ...base, kind: 'edit', change }
  }

  const change =
    EDIT_NAMES[token] !== undefined ||
    record['old_string'] !== undefined ||
    record['oldString'] !== undefined ||
    record['old_str'] !== undefined ||
    (record['edits'] !== undefined && paths.length > 0) ||
    (typeof record['patch'] === 'string' && /^\*\*\* Begin Patch|^--- /mu.test(record['patch']))
      ? editFacts(record, token, paths)
      : undefined
  if (change) return { ...base, kind: 'edit', change }

  // An ACP title is often the command itself, in backticks: "`bun test`".
  const titled = /^`([^`]+)`$/u.exec(name ?? '')?.[1]?.trim()
  const command =
    commandValue(rawCommand) ??
    (COMMAND_NAMES.has(token) ? plainInput : undefined) ??
    titled ??
    (COMMAND_NAMES.has(token) ? firstString(record, ['script', 'code', 'args']) : undefined)
  if (command !== undefined || COMMAND_NAMES.has(token)) {
    const intent = command !== undefined ? commandIntent(command) : undefined
    return {
      ...base,
      kind: 'command',
      ...(command !== undefined ? { command } : {}),
      ...(intent
        ? {
            intent: intent.intent,
            paths: intent.paths.length > 0 ? intent.paths : paths,
            ...(intent.query !== undefined ? { query: intent.query } : {}),
            ...(intent.target !== undefined ? { target: intent.target } : {}),
          }
        : {}),
    }
  }

  const url = firstString(record, ['url', 'uri', 'href'])
  if (
    WEB_FETCH_NAMES.has(token) ||
    (url !== undefined && /^https?:/iu.test(url) && !WEB_SEARCH_NAMES.has(token))
  )
    return {
      ...base,
      kind: 'web-fetch',
      ...(url !== undefined ? { url } : {}),
    }

  const query =
    firstString(record, SEARCH_QUERY_KEYS) ??
    (SEARCH_NAMES.has(token) || WEB_SEARCH_NAMES.has(token) ? plainInput : undefined)
  if (WEB_SEARCH_NAMES.has(token) || (token.includes('web') && token.includes('search')))
    return {
      ...base,
      kind: 'web-search',
      ...(query !== undefined ? { query } : {}),
    }

  const glob = firstString(record, SEARCH_GLOB_KEYS)
  const target = firstString(record, SEARCH_TARGET_KEYS)
  const located = {
    ...(query !== undefined ? { query } : {}),
    ...(glob !== undefined ? { glob } : {}),
    ...(target !== undefined ? { target } : {}),
  }
  if (LIST_NAMES.has(token)) {
    // A glob tool's `pattern` is the glob.
    const pattern = glob ?? query
    return {
      ...base,
      kind: 'list',
      paths: [],
      ...(pattern !== undefined ? { glob: pattern } : {}),
      ...(target !== undefined ? { target } : {}),
    }
  }
  if (SEARCH_NAMES.has(token) || (query !== undefined && token.includes('search')))
    return { ...base, kind: 'search', paths: [], ...located }

  if (QUESTION_NAMES.has(token)) return { ...base, kind: 'question' }
  if (THINK_NAMES.has(token)) return { ...base, kind: 'think' }

  if (
    IMAGE_NAMES.has(token) ||
    (paths.length > 0 &&
      paths.every((path) => IMAGE_PATH.test(path)) &&
      (READ_NAMES.has(token) || token === ''))
  )
    return { ...base, kind: 'image' }

  const pathOnly =
    paths.length > 0 &&
    Object.keys(record).every((key) =>
      [
        ...PATH_KEYS,
        'paths',
        'files',
        'file_paths',
        'offset',
        'limit',
        'line',
        'lines',
        'start_line',
        'end_line',
        'encoding',
      ].includes(key)
    )
  if (READ_NAMES.has(token) || (pathOnly && !name?.includes('.')))
    return {
      ...base,
      kind: 'read',
      ...(paths.length === 0 && plainInput ? { paths: [plainInput] } : {}),
    }

  // `workspace.search`, `linear/create_issue`: a tool a server or plugin provides.
  const scoped = /^([A-Za-z0-9_-]+)[./]([A-Za-z0-9_.-]+)$/u.exec(name ?? '')
  if (scoped) return { ...base, kind: 'mcp', server: scoped[1]!, tool: scoped[2]! }

  return { ...base, kind: 'tool' }
}

// ---- Titles ----

/** The last parts of a long or absolute path, as bb's compact path does. */
export function compactPath(path: string): string {
  const parts = path.split(/[\\/]/u).filter(Boolean)
  const absolute = /^(?:\/|[A-Za-z]:[\\/]|~)/u.test(path)
  if (!absolute && parts.length <= 4) return path
  return parts.slice(-3).join('/')
}

const fileName = (path: string) => path.split(/[\\/]/u).findLast(Boolean) ?? path

const statPart = (additions?: number, deletions?: number): string | undefined => {
  const parts = [
    additions !== undefined && additions > 0 ? `+${additions.toLocaleString('en-US')}` : undefined,
    deletions !== undefined && deletions > 0 ? `-${deletions.toLocaleString('en-US')}` : undefined,
  ].filter(Boolean)
  return parts.length > 0 ? parts.join(' ') : undefined
}

function title(verb: string, subject?: string, code = false, suffix?: string): WorkTitle {
  const text = [verb, code && subject !== undefined ? `\`${subject}\`` : subject, suffix]
    .filter((part) => part !== undefined && part.length > 0)
    .join(' ')
  return {
    verb,
    ...(subject !== undefined && subject.length > 0 ? { subject, code } : {}),
    ...(suffix !== undefined ? { suffix } : {}),
    text,
  }
}

const active = (status: WorkStepStatus) => status === 'running' || status === 'pending'

const VERBS: Readonly<Record<FileChangeAction, readonly [past: string, present: string]>> = {
  created: ['Created', 'Creating'],
  wrote: ['Wrote', 'Writing'],
  edited: ['Edited', 'Editing'],
  deleted: ['Deleted', 'Deleting'],
  renamed: ['Renamed', 'Renaming'],
}

function readTitle(
  paths: readonly string[],
  live: boolean,
  verbs: readonly [string, string] = ['Read', 'Reading'],
  thing = 'a file'
): WorkTitle {
  const first = paths[0]
  const more = paths.length > 1 ? `+${paths.length - 1} more` : undefined
  return first === undefined
    ? title(`${live ? verbs[1] : verbs[0]} ${thing}`)
    : title(live ? verbs[1]! : verbs[0]!, compactPath(first), false, more)
}

function searchTitle(facts: ToolCallFacts, live: boolean): WorkTitle {
  const where = facts.target !== undefined ? `in ${compactPath(facts.target)}` : undefined
  if (facts.query !== undefined)
    return title(live ? 'Searching for' : 'Searched for', facts.query, true, where)
  if (facts.glob !== undefined)
    return title(live ? 'Finding files matching' : 'Found files matching', facts.glob, true, where)
  return title(live ? 'Searching' : 'Searched', where)
}

function listTitle(facts: ToolCallFacts, live: boolean): WorkTitle {
  if (facts.glob !== undefined) return searchTitle({ ...facts, query: undefined }, live)
  return facts.target !== undefined
    ? title(live ? 'Listing' : 'Listed', compactPath(facts.target))
    : title(live ? 'Listing files' : 'Listed files')
}

const serverName = (server: string) =>
  server
    .split(/[_-]/u)
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(' ')

/**
 * A call's title in its status's tense: "Running `bun test`" while it runs, "Ran `bun test`" once
 * it ended (bb `mapWorkTitle`, T3 `workEntryDisplayLabel`). A failed or stopped call keeps the
 * past tense; its mark and meta say how it ended.
 */
export function workTitle(facts: ToolCallFacts, status: WorkStepStatus): WorkTitle {
  const live = active(status)
  switch (facts.kind) {
    case 'command':
      if (facts.intent === 'read' && facts.paths.length > 0) return readTitle(facts.paths, live)
      if (facts.intent === 'search' && facts.query !== undefined) return searchTitle(facts, live)
      if (facts.intent === 'list') return listTitle(facts, live)
      return facts.command !== undefined
        ? title(live ? 'Running' : 'Ran', facts.command, true)
        : title(live ? 'Running a command' : 'Ran a command')
    case 'read':
      return readTitle(facts.paths, live)
    case 'image':
      return readTitle(facts.paths.map(fileName), live, ['Viewed', 'Viewing'], 'an image')
    case 'search':
      return searchTitle(facts, live)
    case 'list':
      return listTitle(facts, live)
    case 'edit': {
      const action = facts.change?.action ?? 'edited'
      const [past, present] = VERBS[action]
      const first = facts.paths[0]
      const more = facts.paths.length > 1 ? `+${facts.paths.length - 1} more` : undefined
      const stats = statPart(facts.change?.additions, facts.change?.deletions)
      const suffix = [more, stats].filter(Boolean).join(' ') || undefined
      return first === undefined
        ? title(live ? `${present} files` : `${past} files`, undefined, false, stats)
        : title(live ? present : past, fileName(first), false, suffix)
    }
    case 'web-search':
      return facts.query !== undefined
        ? title(live ? 'Searching the web for' : 'Searched the web for', facts.query)
        : title(live ? 'Searching the web' : 'Searched the web')
    case 'web-fetch':
      return facts.url !== undefined
        ? title(live ? 'Fetching' : 'Fetched', hostPath(facts.url))
        : title(live ? 'Fetching a page' : 'Fetched a page')
    case 'plan': {
      const plan = facts.plan
      const progress = plan && plan.total > 0 ? `${plan.done}/${plan.total}` : undefined
      return title(live ? 'Updating the plan' : 'Updated the plan', undefined, false, progress)
    }
    case 'subagent':
      return title(live ? 'Running subagent' : 'Ran subagent', facts.agent ?? facts.name)
    case 'mcp':
      return title(
        live ? 'Using' : 'Used',
        `${serverName(facts.server ?? 'tool')}: ${facts.tool ?? facts.name ?? ''}`.replace(
          /: $/u,
          ''
        )
      )
    case 'question':
      return title(live ? 'Asking a question' : 'Asked a question')
    case 'think':
      return title(live ? 'Thinking' : 'Thought')
    case 'tool':
      return facts.name !== undefined
        ? title(live ? 'Using' : 'Used', facts.name)
        : title(live ? 'Using a tool' : 'Used a tool')
  }
}

// ---- Group summaries (bb `timeline-view.ts`) ----

export type WorkStep = Readonly<{
  facts: ToolCallFacts
  status: WorkStepStatus
}>

export function plural(count: number, singular: string, pluralName?: string): string {
  return `${count.toLocaleString('en-US')} ${count === 1 ? singular : (pluralName ?? `${singular}s`)}`
}

const lowerFirst = (value: string) =>
  value.length === 0 ? value : value.charAt(0).toLowerCase() + value.slice(1)

type Category =
  | 'exploration'
  | 'commands'
  | 'edits'
  | 'web'
  | 'subagents'
  | 'tools'
  | 'plan'
  | 'images'

function category(facts: ToolCallFacts): Category | undefined {
  switch (facts.kind) {
    case 'command':
      return facts.intent !== undefined ? 'exploration' : 'commands'
    case 'read':
    case 'search':
    case 'list':
      return 'exploration'
    case 'edit':
      return 'edits'
    case 'web-search':
    case 'web-fetch':
      return 'web'
    case 'subagent':
      return 'subagents'
    case 'plan':
      return 'plan'
    case 'image':
      return 'images'
    case 'mcp':
    case 'tool':
    case 'question':
      return 'tools'
    case 'think':
      return undefined
  }
}

export type WorkSummary = Readonly<{
  /** The sentence: "Explored 4 files, ran 2 commands". */
  text: string
  /** Steps that failed. */
  failed: number
  /** Steps counted. */
  steps: number
}>

/**
 * One sentence for a run of calls, in the order their kinds first appear: "Explored 4 files, 2
 * searches, ran 2 commands, edited 3 files" (bb `buildTimelineWorkSummaryLabel`). `active` gives
 * the present tense for a run still going. Reads, searches and listings are one "explored" phrase;
 * a file read twice is one file.
 */
export function summarizeWork(
  steps: readonly WorkStep[],
  options: { active?: boolean } = {}
): WorkSummary {
  const live = options.active === true
  const order: Category[] = []
  const files = new Set<string>()
  let reads = 0
  let searches = 0
  let lists = 0
  let commands = 0
  const edited = new Map<FileChangeAction, Set<string>>()
  let webSearches = 0
  let webFetches = 0
  let subagents = 0
  let tools = 0
  let plans = 0
  let images = 0
  const exploration: ('files' | 'searches' | 'lists')[] = []
  const note = (kind: 'files' | 'searches' | 'lists') => {
    if (!exploration.includes(kind)) exploration.push(kind)
  }
  let counted = 0
  for (const { facts } of steps) {
    const kind = category(facts)
    if (kind === undefined) continue
    counted += 1
    if (!order.includes(kind)) order.push(kind)
    switch (kind) {
      case 'exploration': {
        const intent = facts.kind === 'command' ? facts.intent : facts.kind
        if (intent === 'read') {
          note('files')
          if (facts.paths.length === 0) reads += 1
          for (const path of facts.paths) files.add(path)
        } else if (intent === 'search') {
          note('searches')
          searches += 1
        } else {
          note('lists')
          lists += 1
        }
        break
      }
      case 'commands':
        commands += 1
        break
      case 'edits': {
        const action = facts.change?.action ?? 'edited'
        const set = edited.get(action) ?? new Set<string>()
        set.add(facts.paths[0] ?? `#${set.size}`)
        edited.set(action, set)
        break
      }
      case 'web':
        if (facts.kind === 'web-search') webSearches += 1
        else webFetches += 1
        break
      case 'subagents':
        subagents += 1
        break
      case 'tools':
        tools += 1
        break
      case 'plan':
        plans += 1
        break
      case 'images':
        images += 1
        break
    }
  }
  const verb = (past: string, present: string) => (live ? present : past)
  const phrase = (kind: Category): string | undefined => {
    switch (kind) {
      case 'exploration': {
        const parts = exploration.map((part) =>
          part === 'files'
            ? plural(files.size + reads, 'file')
            : part === 'searches'
              ? plural(searches, 'search', 'searches')
              : plural(lists, 'listing')
        )
        return `${verb('Explored', 'Exploring')} ${parts.join(', ')}`
      }
      case 'commands':
        return `${verb('Ran', 'Running')} ${plural(commands, 'command')}`
      case 'edits': {
        const actions = [...edited.entries()]
        const total = actions.reduce((sum, [, set]) => sum + set.size, 0)
        if (actions.length === 1) {
          const [past, present] = VERBS[actions[0]![0]]
          return `${verb(past, present)} ${plural(total, 'file')}`
        }
        return `${verb('Changed', 'Changing')} ${plural(total, 'file')}`
      }
      case 'web': {
        const parts = [
          webSearches > 0 ? plural(webSearches, 'search query', 'search queries') : undefined,
          webFetches > 0 ? plural(webFetches, 'web page') : undefined,
        ].filter(Boolean)
        return `${verb('Researched', 'Researching')} ${parts.join(', ')}`
      }
      case 'subagents':
        return `${verb('Ran', 'Running')} ${plural(subagents, 'subagent')}`
      case 'tools':
        return `${verb('Used', 'Using')} ${plural(tools, 'tool')}`
      case 'plan':
        return plans === 1
          ? verb('Updated the plan', 'Updating the plan')
          : `${verb('Updated', 'Updating')} the plan ${plans} times`
      case 'images':
        return `${verb('Viewed', 'Viewing')} ${plural(images, 'image')}`
    }
  }
  const phrases = order.map(phrase).filter((value): value is string => value !== undefined)
  const failed = steps.filter((step) => step.status === 'failed').length
  if (phrases.length === 0) {
    const thoughts = steps.filter((step) => step.facts.kind === 'think').length
    return {
      text: thoughts > 0 ? verb('Thought', 'Thinking') : verb('Worked', 'Working'),
      failed,
      steps: counted,
    }
  }
  return {
    text: phrases.map((value, index) => (index === 0 ? value : lowerFirst(value))).join(', '),
    failed,
    steps: counted,
  }
}

// ---- Change summary ----

export type ChangeSummary = Readonly<{
  files: readonly Readonly<{
    path: string
    action: FileChangeAction
    additions?: number
    deletions?: number
    patch?: string
  }>[]
  additions: number
  deletions: number
  text: string
}>

/**
 * What the edits of a turn changed, one row per file with its line counts summed: "Changed 3
 * files +40 -12". Nothing when no step edited a file.
 */
export function summarizeChanges(steps: readonly WorkStep[]): ChangeSummary | undefined {
  const byPath = new Map<
    string,
    {
      path: string
      action: FileChangeAction
      additions?: number
      deletions?: number
      patches: string[]
    }
  >()
  for (const { facts, status } of steps) {
    if (facts.kind !== 'edit' || status === 'failed' || status === 'cancelled') continue
    for (const [index, path] of (facts.paths.length > 0 ? facts.paths : ['file']).entries()) {
      const entry = byPath.get(path) ?? {
        path,
        action: facts.change?.action ?? 'edited',
        patches: [],
      }
      // Line counts belong to the call, so they are added to its first file only.
      if (index === 0) {
        if (facts.change?.additions !== undefined)
          entry.additions = (entry.additions ?? 0) + facts.change.additions
        if (facts.change?.deletions !== undefined)
          entry.deletions = (entry.deletions ?? 0) + facts.change.deletions
        if (facts.change?.patch !== undefined) entry.patches.push(facts.change.patch)
      }
      if (entry.action !== facts.change?.action && entry.action !== 'created')
        entry.action = 'edited'
      byPath.set(path, entry)
    }
  }
  if (byPath.size === 0) return undefined
  const files = [...byPath.values()].map(({ patches, ...file }) => ({
    ...file,
    ...(patches.length > 0 ? { patch: patches.join('\n') } : {}),
  }))
  const additions = files.reduce((sum, file) => sum + (file.additions ?? 0), 0)
  const deletions = files.reduce((sum, file) => sum + (file.deletions ?? 0), 0)
  const stats = statPart(additions, deletions)
  return {
    files,
    additions,
    deletions,
    text: `Changed ${plural(files.length, 'file')}${stats ? ` ${stats}` : ''}`,
  }
}

// ---- Durations and turn folds (bb `format-helpers.ts`, `mapTurnTitle`) ----

/** `450` → `<1s`, `14_000` → `14s`, `134_000` → `2m 14s`, `3_723_000` → `1h 2m 3s`. */
export function formatWorkDuration(durationMs: number): string {
  if (!Number.isFinite(durationMs) || durationMs < 1_000) return '<1s'
  const total = Math.round(durationMs / 1_000)
  const hours = Math.floor(total / 3_600)
  const minutes = Math.floor((total % 3_600) / 60)
  const seconds = total % 60
  return [
    hours > 0 ? `${hours}h` : '',
    minutes > 0 ? `${minutes}m` : '',
    seconds > 0 ? `${seconds}s` : '',
  ]
    .filter(Boolean)
    .join(' ')
}

/**
 * The line a turn's work folds into: "Working for 12s" while it runs, "Worked for 2m 14s" once it
 * ended, and just "Working" / "Worked" when no time was observed.
 */
export function turnFoldTitle(input: { active: boolean; durationMs?: number }): string {
  const verb = input.active ? 'Working' : 'Worked'
  return input.durationMs === undefined || input.durationMs < 0
    ? verb
    : `${verb} for ${formatWorkDuration(input.durationMs)}`
}
