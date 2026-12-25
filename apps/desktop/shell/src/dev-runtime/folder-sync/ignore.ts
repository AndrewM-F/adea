// `.gitignore` rules for a folder that is not a git checkout (adea#317, Files mode). A checkout's
// file list comes from git itself (`git ls-files`), which also reads `.git/info/exclude` and the
// person's global excludes; a plain folder has only its `.gitignore` files, read here with git's
// own pattern rules (gitignore(5)): blank lines and `#` comments skipped, `!` re-includes, a
// trailing `/` matches directories only, a pattern with a `/` before its end is anchored to the
// `.gitignore`'s directory, `*` and `?` stay inside one segment, `**` spans segments, `[...]` is a
// class, and the last matching rule wins. A directory that is ignored is never entered, so a file
// inside it cannot be re-included (git's rule too).
//
// The `.gitignore` text can come from the paired machine's copy of the folder, so it is untrusted:
// no regular expression is ever built from it. A pattern is compiled into a short list of tokens
// and matched by stepping every live token position forward one character at a time (an NFA
// simulation, no backtracking), so a match costs at most pattern tokens x path length whatever the
// pattern looks like.

type Token =
  | Readonly<{ kind: 'char'; char: string }>
  /** `?`: one character other than `/`. */
  | Readonly<{ kind: 'one' }>
  /** `[...]`: one character other than `/` that is (or with `negate`, is not) in the class. */
  | Readonly<{ kind: 'class'; negate: boolean; chars: string; ranges: readonly string[] }>
  /** `*`: any run of characters other than `/`. */
  | Readonly<{ kind: 'star' }>
  /** `**` then `/`: zero or more whole directories (nothing, or anything that ends in `/`). */
  | Readonly<{ kind: 'dirs' }>
  /** A trailing `**`: anything at all. */
  | Readonly<{ kind: 'all' }>

export type IgnoreRule = Readonly<{
  /** The directory the `.gitignore` sits in, relative to the folder ('' for the folder itself). */
  base: string
  tokens: readonly Token[]
  negate: boolean
  directoryOnly: boolean
}>

/** Reads a `[...]` class starting at `open`; undefined when it never closes. */
function readClass(glob: string, open: number): { token: Token; end: number } | undefined {
  let index = open + 1
  let negate = false
  if (glob[index] === '!' || glob[index] === '^') {
    negate = true
    index++
  }
  let chars = ''
  const ranges: string[] = []
  let first = true
  while (index < glob.length) {
    let char = glob[index]!
    if (char === ']' && !first)
      return { token: { kind: 'class', negate, chars, ranges }, end: index }
    first = false
    if (char === '\\' && index + 1 < glob.length) char = glob[++index]!
    if (glob[index + 1] === '-' && index + 2 < glob.length && glob[index + 2] !== ']') {
      let to = glob[index + 2]!
      index += 2
      if (to === '\\' && index + 1 < glob.length) to = glob[++index]!
      ranges.push(char + to)
    } else chars += char
    index++
  }
  return undefined
}

/**
 * Turns one glob into tokens over a path relative to the rule's base. Undefined for a pattern
 * with a `[` that never closes: git's matcher fails such a pattern against every path.
 */
function compileGlob(glob: string): Token[] | undefined {
  const tokens: Token[] = []
  const push = (token: Token) => {
    // Runs of `*`, or of `**` then `/`, collapse to one: they match the same paths.
    const last = tokens.at(-1)
    if ((token.kind === 'star' || token.kind === 'dirs') && last?.kind === token.kind) return
    tokens.push(token)
  }
  for (let index = 0; index < glob.length; index++) {
    const char = glob[index]!
    if (char === '\\' && index + 1 < glob.length) {
      push({ kind: 'char', char: glob[++index]! })
      continue
    }
    if (char === '*') {
      if (glob[index + 1] === '*') {
        const before = index === 0 || glob[index - 1] === '/'
        const after = index + 2 === glob.length || glob[index + 2] === '/'
        if (before && after) {
          index++
          if (glob[index + 1] === '/') {
            index++
            push({ kind: 'dirs' })
          } else push({ kind: 'all' })
          continue
        }
      }
      push({ kind: 'star' })
      continue
    }
    if (char === '?') {
      push({ kind: 'one' })
      continue
    }
    if (char === '[') {
      const read = readClass(glob, index)
      if (!read) return undefined
      push(read.token)
      index = read.end
      continue
    }
    push({ kind: 'char', char })
  }
  return tokens
}

function inClass(token: Extract<Token, { kind: 'class' }>, char: string): boolean {
  let found = token.chars.includes(char)
  for (const range of token.ranges) {
    if (found) break
    found = char >= range[0]! && char <= range[1]!
  }
  return found !== token.negate
}

/**
 * Whether `tokens` match all of `path`. Keeps the list of token positions reachable after each
 * character, each position at most once, so the work is bounded by tokens x path length.
 */
function matchTokens(tokens: readonly Token[], path: string): boolean {
  const count = tokens.length
  // `seen[position] === step` marks a position already in the list for this step.
  const seen = new Int32Array(count + 1).fill(-1)
  let current: number[] = []
  let next: number[] = []
  // Adds a position and every position after it that the optional tokens let it skip to.
  const add = (list: number[], from: number, step: number) => {
    for (let position = from; position <= count && seen[position] !== step; position++) {
      seen[position] = step
      list.push(position)
      const kind = tokens[position]?.kind
      if (kind !== 'star' && kind !== 'dirs' && kind !== 'all') break
    }
  }
  add(current, 0, 0)
  for (let index = 0; index < path.length; index++) {
    const char = path[index]!
    const step = index + 1
    next.length = 0
    for (const position of current) {
      const token = tokens[position]
      if (!token) continue
      switch (token.kind) {
        case 'char':
          if (char === token.char) add(next, position + 1, step)
          break
        case 'one':
          if (char !== '/') add(next, position + 1, step)
          break
        case 'class':
          if (char !== '/' && inClass(token, char)) add(next, position + 1, step)
          break
        case 'star':
          if (char !== '/') add(next, position, step)
          break
        case 'dirs':
          // Inside a folder's name it only reads on; what follows it starts after a `/`.
          if (char === '/') add(next, position, step)
          else if (seen[position] !== step) {
            seen[position] = step
            next.push(position)
          }
          break
        case 'all':
          add(next, position, step)
          break
      }
    }
    if (next.length === 0) return false
    ;[current, next] = [next, current]
  }
  return seen[count] === path.length
}

/**
 * Whether one path segment (a name, no `/`) matches a glob, with the same linear-time matcher:
 * for globs read from untrusted files where a regex would risk catastrophic backtracking.
 */
export function segmentMatches(glob: string, name: string): boolean {
  const tokens = compileGlob(glob)
  return tokens !== undefined && matchTokens(tokens, name)
}

/** The line with trailing whitespace dropped, unless the last of it is escaped with `\`. */
function trimTrailing(line: string): string {
  let end = line.length
  while (end > 0 && /\s/.test(line[end - 1]!)) end--
  if (end < line.length && end > 0 && line[end - 1] === '\\') end++
  return line.slice(0, end)
}

/** The rules of one `.gitignore`, read from its text. */
export function parseGitignore(text: string, base: string): IgnoreRule[] {
  const rules: IgnoreRule[] = []
  // Git skips a byte order mark at the start of the file.
  for (const raw of text.replace(/^\uFEFF/, '').split('\n')) {
    let line = trimTrailing(raw)
    if (line === '' || line.startsWith('#')) continue
    let negate = false
    if (line.startsWith('!')) {
      negate = true
      line = line.slice(1)
    } else if (line.startsWith('\\!') || line.startsWith('\\#')) line = line.slice(1)
    let directoryOnly = false
    if (line.endsWith('/')) {
      directoryOnly = true
      line = line.slice(0, -1)
    }
    if (line === '') continue
    const anchored = line.includes('/')
    if (line.startsWith('/')) line = line.slice(1)
    const tokens = compileGlob(line)
    if (!tokens) continue
    // An unanchored pattern matches at any depth: as if it began with `**/`.
    if (!anchored && tokens[0]?.kind !== 'dirs') tokens.unshift({ kind: 'dirs' })
    rules.push({ base, tokens, negate, directoryOnly })
  }
  return rules
}

/**
 * Whether one rule's pattern matches `path` (relative to the folder), ignoring its `negate` flag.
 * A path outside the rule's base never matches.
 */
export function ruleMatches(rule: IgnoreRule, path: string, directory: boolean): boolean {
  if (rule.directoryOnly && !directory) return false
  let relative: string
  if (rule.base === '') relative = path
  else if (path.startsWith(`${rule.base}/`)) relative = path.slice(rule.base.length + 1)
  else return false
  return matchTokens(rule.tokens, relative)
}

/** Whether `path` (relative to the folder) is ignored by `rules`, read in order. */
export function isIgnored(rules: readonly IgnoreRule[], path: string, directory: boolean): boolean {
  let ignored = false
  for (const rule of rules) if (ruleMatches(rule, path, directory)) ignored = !rule.negate
  return ignored
}
