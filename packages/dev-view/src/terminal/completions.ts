// Suggestions for the Adea view input: a ghost suggestion from history and a
// Tab completion menu for the word under the cursor. Pure functions; the
// pane owns the history (commands the shell wrapper reported) and the UI.

/** Subcommands for tools people type all day. Static, so suggestions never run anything. */
const SUBCOMMANDS: Readonly<Record<string, readonly string[]>> = {
  git: [
    'add',
    'bisect',
    'blame',
    'branch',
    'checkout',
    'cherry-pick',
    'clean',
    'clone',
    'commit',
    'config',
    'diff',
    'fetch',
    'grep',
    'init',
    'log',
    'merge',
    'mv',
    'pull',
    'push',
    'rebase',
    'reflog',
    'remote',
    'reset',
    'restore',
    'revert',
    'rm',
    'show',
    'stash',
    'status',
    'switch',
    'tag',
    'worktree',
  ],
  but: ['branch', 'commit', 'diff', 'pull', 'push', 'status', 'undo', 'pr', 'stage', 'absorb'],
  bun: [
    'add',
    'build',
    'create',
    'install',
    'link',
    'outdated',
    'pm',
    'remove',
    'run',
    'test',
    'update',
    'upgrade',
    'x',
  ],
  npm: [
    'ci',
    'exec',
    'init',
    'install',
    'link',
    'ls',
    'outdated',
    'publish',
    'run',
    'test',
    'uninstall',
    'update',
    'version',
  ],
  pnpm: ['add', 'dlx', 'exec', 'install', 'outdated', 'remove', 'run', 'test', 'update'],
  yarn: ['add', 'dlx', 'install', 'remove', 'run', 'test', 'up'],
  cargo: [
    'add',
    'bench',
    'build',
    'check',
    'clean',
    'clippy',
    'doc',
    'fmt',
    'install',
    'new',
    'run',
    'test',
    'update',
  ],
  go: ['build', 'fmt', 'generate', 'get', 'install', 'mod', 'run', 'test', 'vet', 'work'],
  docker: [
    'build',
    'compose',
    'exec',
    'images',
    'inspect',
    'logs',
    'ps',
    'pull',
    'push',
    'rm',
    'rmi',
    'run',
    'start',
    'stop',
    'system',
    'volume',
  ],
  kubectl: [
    'apply',
    'config',
    'delete',
    'describe',
    'exec',
    'get',
    'logs',
    'port-forward',
    'rollout',
    'scale',
  ],
  gh: ['api', 'auth', 'issue', 'pr', 'release', 'repo', 'run', 'workflow'],
  glab: ['api', 'auth', 'ci', 'issue', 'mr', 'release', 'repo'],
}

const COMMON_COMMANDS = [
  'cat',
  'cd',
  'chmod',
  'clear',
  'cp',
  'curl',
  'echo',
  'exit',
  'export',
  'find',
  'grep',
  'head',
  'kill',
  'less',
  'ls',
  'make',
  'mkdir',
  'mv',
  'open',
  'ps',
  'pwd',
  'rg',
  'rm',
  'ssh',
  'sudo',
  'tail',
  'top',
  'touch',
  'which',
  ...Object.keys(SUBCOMMANDS),
]

/** The rest of the newest history entry that starts with the draft; empty when none does. */
export function ghostSuggestion(draft: string, history: readonly string[]): string {
  if (draft.trim() === '' || draft.includes('\n')) return ''
  for (const entry of history) {
    if (entry.length > draft.length && entry.startsWith(draft)) return entry.slice(draft.length)
  }
  return ''
}

/**
 * The grey text after the caret as the person types: the rest of a remembered command, or else
 * the rest of the word under the caret (a command, a subcommand, a word used there before).
 * Tab or → takes it. A word that is still empty suggests nothing, so a space never fills itself.
 */
export function inlineSuggestion(draft: string, history: readonly string[]): string {
  const remembered = ghostSuggestion(draft, history)
  if (remembered || draft.includes('\n')) return remembered
  const request = completionsAt(draft, draft.length, { history })
  const best = request.items[0]
  if (request.word === '' || !best) return ''
  return best.value.slice(request.word.length)
}

/** The rest of a path word, from the first file or folder that completes it ("/" for a folder). */
export function pathSuggestion(
  word: string,
  paths: readonly { value: string; directory: boolean }[]
): string {
  if (word === '') return ''
  for (const path of paths) {
    const value = path.directory && !/[\\/]'?$/.test(path.value) ? `${path.value}/` : path.value
    if (value.length > word.length && value.startsWith(word)) return value.slice(word.length)
  }
  return ''
}

/** A path as the shell reads it back as one word: `my file` is `my\ file`, or quoted in PowerShell. */
export function pathWord(path: string, powershell: boolean): string {
  if (powershell)
    return /[\s'"`$&;,@(){}|<>#]/.test(path) ? `'${path.replaceAll("'", "''")}'` : path
  return path.replace(/[\s"'`\\$&|;<>(){}[\]*?!#]|^~(?!\/)/g, '\\$&')
}

/** The path a typed word stands for: `my\ fi` and `"my fi` are both `my fi`. */
export function typedPath(word: string, powershell: boolean): string {
  if (powershell) return word.replace(/['"]/g, '')
  let path = ''
  let quote = ''
  for (let index = 0; index < word.length; index++) {
    const char = word[index]!
    if (char === '\\' && quote !== "'") path += word[++index] ?? ''
    else if (char === quote) quote = ''
    else if (quote === '' && (char === '"' || char === "'")) quote = char
    else path += char
  }
  return path
}

/** Where the last word of `segment` starts: a quoted or escaped space is part of a word. */
function lastWordStart(segment: string, powershell: boolean): number {
  let start = 0
  let quote = ''
  for (let index = 0; index < segment.length; index++) {
    const char = segment[index]!
    if (char === '\\' && !powershell && quote !== "'") index++
    else if (char === quote) quote = ''
    else if (quote !== '') continue
    else if (char === '"' || char === "'") quote = char
    else if (/\s/.test(char)) start = index + 1
  }
  return start
}

export type CompletionContext = Readonly<{
  /** Newest first. */
  history: readonly string[]
  /** PowerShell's backslash is a separator; elsewhere it escapes the next character. */
  powershell?: boolean
}>

export type Completion = Readonly<{
  /** Text that replaces the word under the cursor. */
  value: string
  /** Where it came from, shown beside it. */
  detail: 'history' | 'command' | 'subcommand' | 'file' | 'folder'
}>

export type CompletionRequest = Readonly<{
  /** Start of the word being completed. */
  start: number
  end: number
  word: string
  items: readonly Completion[]
}>

const MAX_ITEMS = 8

function words(line: string): string[] {
  return line.split(/\s+/).filter((word) => word !== '')
}

/** Completions for the word that ends at `cursor`. */
export function completionsAt(
  draft: string,
  cursor: number,
  context: CompletionContext
): CompletionRequest {
  const before = draft.slice(0, cursor)
  const lineStart =
    Math.max(
      before.lastIndexOf('\n'),
      before.lastIndexOf(';'),
      before.lastIndexOf('|'),
      before.lastIndexOf('&')
    ) + 1
  const segment = before.slice(lineStart)
  const wordStart = lastWordStart(segment, context.powershell === true)
  const word = segment.slice(wordStart)
  const start = lineStart + wordStart
  const previous = words(segment.slice(0, wordStart))
  const scores = new Map<string, { score: number; detail: Completion['detail'] }>()
  const add = (value: string, score: number, detail: Completion['detail']) => {
    if (value === word || !value.startsWith(word)) return
    const current = scores.get(value)
    if (!current || current.score < score) scores.set(value, { score, detail })
    else current.score += 1
  }
  if (previous.length === 0) {
    context.history.forEach((entry, index) => {
      const first = words(entry)[0]
      if (first) add(first, 1000 - index, 'history')
    })
    for (const command of COMMON_COMMANDS) add(command, 0, 'command')
  } else {
    const command = previous[0]!
    if (previous.length === 1)
      for (const sub of SUBCOMMANDS[command] ?? []) add(sub, 10, 'subcommand')
    // Words that followed the same words before.
    context.history.forEach((entry, index) => {
      const historyWords = words(entry)
      if (historyWords[0] !== command) return
      const position = previous.length
      const candidate = historyWords[position]
      if (candidate) add(candidate, 1000 - index, 'history')
    })
  }
  const items = [...scores.entries()]
    .toSorted((a, b) => b[1].score - a[1].score || a[0].localeCompare(b[0]))
    .slice(0, MAX_ITEMS)
    .map(([value, { detail }]) => ({ value, detail }))
  return { start, end: cursor, word, items }
}

/** Commands whose arguments are usually paths. */
const PATH_COMMANDS = new Set([
  'bat',
  'cat',
  'cd',
  'chmod',
  'code',
  'cp',
  'cursor',
  'head',
  'less',
  'ln',
  'ls',
  'mkdir',
  'more',
  'mv',
  'nano',
  'nvim',
  'open',
  'rm',
  'rmdir',
  'source',
  'tail',
  'touch',
  'vi',
  'vim',
  'zed',
])

/** Whether the word under the cursor should complete as a path. */
export function wantsPathCompletion(
  request: Pick<CompletionRequest, 'word' | 'items' | 'start'>,
  draft: string
): boolean {
  const word = request.word
  if (word.includes('/') || word.startsWith('.') || word.startsWith('~')) return true
  const segment = draft.slice(0, request.start)
  const first = words(segment.split(/[;|&\n]/).at(-1) ?? '')[0]
  if (first === undefined) return false
  if (PATH_COMMANDS.has(first)) return true
  return request.items.length === 0
}

/** The longest prefix every item shares, for a Tab that completes as far as it can. */
export function commonPrefix(items: readonly Completion[]): string {
  if (items.length === 0) return ''
  let prefix = items[0]!.value
  for (const item of items.slice(1)) {
    let length = 0
    while (length < prefix.length && prefix[length] === item.value[length]) length++
    prefix = prefix.slice(0, length)
  }
  // Items that part right after a backslash leave it with nothing to escape.
  if (items.some((item) => /\\[^\w]/.test(item.value)))
    prefix = prefix.replace(/(^|[^\\])((?:\\\\)*)\\$/, '$1$2')
  return prefix
}

/** Applies one completion; a finished word gets a trailing space. */
export function applyCompletion(
  draft: string,
  request: Pick<CompletionRequest, 'start' | 'end'>,
  value: string,
  finished = true
): { draft: string; cursor: number } {
  const suffix = finished && !draft.slice(request.end).startsWith(' ') ? ' ' : ''
  const next = draft.slice(0, request.start) + value + suffix + draft.slice(request.end)
  return { draft: next, cursor: request.start + value.length + suffix.length }
}

/** History newest first, without repeats, capped. */
export function rememberCommand(history: readonly string[], command: string, max = 500): string[] {
  const trimmed = command.trim()
  if (trimmed === '') return [...history]
  return [trimmed, ...history.filter((entry) => entry !== trimmed)].slice(0, max)
}
