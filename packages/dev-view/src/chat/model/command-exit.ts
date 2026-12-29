// What a command's exit code says. Every command ends by itself and hands back a number: 0 is fine,
// and each program gives the others its own meaning. `rg` ends with 1 when nothing matched, a test
// runner when a test failed. An agent's harness marks both as failed, so the chat reads the command
// line to tell them apart: an ending that is a plain answer ("No matches") is a normal step, a real
// failure stays one, and a code whose meaning can't be known is shown as the code.
//
// A shell hands back the code of the last command it ran, so only the commands that can have been
// last are asked: the end of a list, the last part of a pipe, each side of an `&&`.

import { callExitCode, callOutputText } from './call-output'

/** A program's plain answers: what each exit code says that is not a failure. */
const ANSWERS = {
  search: { 1: 'No matches' },
  diff: { 1: 'Files differ' },
  condition: { 1: 'Not true' },
  setting: { 1: 'Not set' },
  lookup: { 1: 'Not found', 2: 'Not found', 127: 'Not found' },
  process: { 1: 'Not running' },
  service: { 1: 'Not active', 3: 'Not active', 4: 'Not found' },
  ignored: { 1: 'Not ignored' },
  tracked: { 1: 'Not tracked' },
  ancestor: { 1: 'Not an ancestor' },
  outdated: { 1: 'Updates available' },
} as const satisfies Record<string, Readonly<Record<number, string>>>

type Rule =
  | keyof typeof ANSWERS
  /** Only reads or lists: a path that isn't there is an answer. */
  | 'look'
  /** Any code but 0 is a failure: tests, lint, builds, git. */
  | 'work'
  /** `cd`: it only fails when the folder isn't there, and then nothing after it ran. */
  | 'folder'
  | 'unknown'

/**
 * A command that can have given a command line its exit code. It names the program and nothing the
 * person or the agent wrote, so it can be kept beside the redacted command line.
 */
export type CommandEnd = Readonly<{ rule: Rule; program?: string }>

/** A reported exit code, and the programs whose output says that a path isn't there. */
export type ExitReport = Readonly<{ code: number; missing?: readonly string[] }>

/** `answer`: the command said something, `words`. `unknown`: only the code is known. */
export type ExitMeaning = Readonly<{ type: 'answer' | 'unknown'; words: string }>

const words = (text: string) => new Set(text.split(' '))
const SEARCH = words('rg grep egrep fgrep zgrep ag ack')
const DIFF = words('diff cmp colordiff')
const LOOK = words('cat nl head tail less more bat wc ls eza find fd tree stat file du realpath')
  .add('readlink')
  .add('sed')
const WORK = words(
  'bun bunx npm npx pnpm yarn node deno tsx tsc vite turbo nx python python3 pip pip3 uv uvx ruff ' +
    'mypy pyright pytest tox ruby bundle rake rspec go gofmt cargo rustc make cmake ninja gradle ' +
    'gradlew mvn java javac dotnet swift xcodebuild zig gcc clang jest vitest mocha playwright ' +
    'eslint oxlint oxfmt biome prettier mise just git gh glab but kubectl terraform curl wget tar ' +
    'unzip zip cp mv rm mkdir touch chmod chown ln apt apt-get brew pacman patch'
)
/** Never the reason a command line ended with an error. */
const QUIET = words('echo printf true : export unset pushd popd sleep shopt alias umask')
/** A program or script named after a check: `./scripts/preflight`, `run-tests.sh`. */
const CHECK =
  /(?:^|[^a-z])(?:tests?|lint|checks?|typecheck|verify|preflight|build|validate|format)(?:[^a-z]|$)/iu
const SHELL = /^(?:ba|z|da|k|)sh$/u

type Token = Readonly<{ word: string } | { op: string }>

/** Text this module can't follow. The command line's end is then unknown. */
class Unread extends Error {}

/** The index after a `$(…)`, `(…)` or backtick that starts at `at`. */
function closing(text: string, at: number, close: string): number {
  let depth = 0
  for (let index = at; index < text.length; index += 1) {
    const character = text[index]!
    if (character === '\\') index += 1
    else if (character === "'" && close === ')') {
      index = text.indexOf("'", index + 1)
      if (index < 0) break
    } else if (close === ')' && character === '(') depth += 1
    else if (character === close) {
      depth -= 1
      if (depth <= 0) return index + 1
    }
  }
  throw new Unread()
}

/** A command line as words and operators. Redirects, comments and here-documents are left out. */
function tokens(text: string): Token[] {
  const found: Token[] = []
  const documents: { end: string; tabs: boolean }[] = []
  let word: string | undefined
  // The next word is where a redirect goes, or a here-document's last line.
  let skip: 'target' | 'document' | 'tabbed' | undefined
  let index = 0
  const flush = () => {
    if (word === undefined) return
    if (skip === undefined) found.push({ word })
    else if (skip !== 'target') documents.push({ end: word, tabs: skip === 'tabbed' })
    skip = undefined
    word = undefined
  }
  while (index < text.length) {
    const character = text[index]!
    if (character === '\\') {
      if (text[index + 1] !== '\n') word = (word ?? '') + (text[index + 1] ?? '')
      index += 2
    } else if (character === "'") {
      const end = text.indexOf("'", index + 1)
      if (end < 0) throw new Unread()
      word = (word ?? '') + text.slice(index + 1, end)
      index = end + 1
    } else if (character === '"') {
      word ??= ''
      index += 1
      while (text[index] !== '"') {
        if (index >= text.length) throw new Unread()
        const from = index
        if (text[index] === '\\') {
          if (!/["\\$`\n]/u.test(text[index + 1] ?? '')) word += '\\'
          word += text[index + 1] ?? ''
          index += 2
          continue
        }
        if (text.startsWith('$(', index)) index = closing(text, index + 1, ')')
        else index += 1
        word += text.slice(from, index)
      }
      index += 1
    } else if (character === '`') {
      const end = text.indexOf('`', index + 1)
      if (end < 0) throw new Unread()
      word = `${word ?? ''}$(${text.slice(index + 1, end)})`
      index = end + 1
    } else if (/^[$<>]\(/u.test(text.slice(index, index + 2))) {
      const end = closing(text, index + 1, ')')
      word = (word ?? '') + text.slice(index, end)
      index = end
    } else if (character === '#' && word === undefined) {
      const end = text.indexOf('\n', index)
      index = end < 0 ? text.length : end
    } else if (character === '<' || character === '>' || text.startsWith('&>', index)) {
      // `2>&1`: the number belongs to the redirect.
      if (word !== undefined && /^\d+$/u.test(word)) word = undefined
      flush()
      const operator = /^(?:&>>?|<<<|<<-?|<&|<>|>>|>&|>\||[<>])/u.exec(text.slice(index))![0]
      skip = operator === '<<' ? 'document' : operator === '<<-' ? 'tabbed' : 'target'
      index += operator.length
    } else if (character === '\n') {
      flush()
      found.push({ op: ';' })
      index += 1
      for (const { end, tabs } of documents.splice(0))
        for (;;) {
          if (index >= text.length) break
          const stop = text.indexOf('\n', index)
          const line = text.slice(index, stop < 0 ? text.length : stop)
          index = stop < 0 ? text.length : stop + 1
          if ((tabs ? line.replace(/^\t+/u, '') : line) === end) break
        }
    } else if (/\s/u.test(character)) {
      flush()
      index += 1
    } else if (/[;&|()]/u.test(character)) {
      flush()
      const op = /^(?:&&|\|\||;;|\|&|[;&|()])/u.exec(text.slice(index))![0]
      found.push({ op: op === '|&' ? '|' : op })
      index += op.length
    } else {
      word = (word ?? '') + character
      index += 1
    }
  }
  flush()
  return found
}

const UNKNOWN: CommandEnd = { rule: 'unknown' }
const flagged = (args: readonly string[], ...flags: string[]) =>
  args.some((arg) => flags.includes(arg))

/** What a `git` command's code says; most of them only fail. */
function gitEnd(given: readonly string[]): CommandEnd {
  let at = 0
  while (given[at]?.startsWith('-')) at += /^-[cC]$/u.test(given[at]!) ? 2 : 1
  const [verb, ...args] = given.slice(at)
  const program = 'git'
  if (verb === 'grep') return { rule: 'search', program }
  if (verb === 'diff' && flagged(args, '--exit-code', '--quiet', '--no-index'))
    return { rule: 'diff', program }
  if (verb === 'config') {
    const names = args.filter((arg) => !arg.startsWith('-'))
    if (flagged(args, '--get', '--get-all', '--get-regexp') || names[0] === 'get')
      return { rule: 'setting', program }
    if (names.length === 1 && names[0]!.includes('.') && !args.some((arg) => /unset/u.test(arg)))
      return { rule: 'setting', program }
  }
  if (verb === 'symbolic-ref' && flagged(args, '-q', '--quiet')) return { rule: 'setting', program }
  if (verb === 'merge-base' && flagged(args, '--is-ancestor')) return { rule: 'ancestor', program }
  if (verb === 'check-ignore') return { rule: 'ignored', program }
  if (verb === 'ls-files' && flagged(args, '--error-unmatch')) return { rule: 'tracked', program }
  if (
    verb === 'show-ref' ||
    (verb === 'rev-parse' && flagged(args, '-q', '--quiet')) ||
    (verb === 'ls-remote' && flagged(args, '--exit-code'))
  )
    return { rule: 'lookup', program }
  return { rule: 'work', program }
}

/** The ends of one command: itself, or what a wrapper such as `timeout` or `bash -c` runs. */
function commandEnd(given: readonly string[], depth: number): readonly CommandEnd[] {
  let at = 0
  while (/^[A-Za-z_]\w*\+?=/u.test(given[at] ?? '')) at += 1
  // `x=$(rg foo)` hands back what ran inside it.
  if (at === given.length) return given.some((word) => word.includes('$(')) ? [UNKNOWN] : []
  const program = given[at]!.split('/').at(-1)!
  const args = given.slice(at + 1)
  const inner = (from: number) => commandEnd(args.slice(from), depth)
  const firstWord = () => {
    const found = args.findIndex((arg) => !arg.startsWith('-'))
    return found < 0 ? args.length : found
  }
  if (program === 'command' || program === 'type' || program === 'which' || program === 'hash')
    return program === 'command' && !flagged(args, '-v', '-V')
      ? inner(firstWord())
      : [{ rule: 'lookup', program }]
  if (['builtin', 'exec', 'nohup', 'time', 'env', 'nice', 'stdbuf'].includes(program))
    return args.length > 0 ? inner(firstWord()) : []
  if (program === 'sudo') return flagged(args, '-u', '-g') ? [UNKNOWN] : inner(firstWord())
  if (program === 'timeout') {
    const duration = args.findIndex((arg) => /^[\d.]+[smhd]?$/u.test(arg))
    return duration < 0 ? [UNKNOWN] : inner(duration + 1)
  }
  if (SHELL.test(program)) {
    const script = args.findIndex((arg) => /^-\w*c$/u.test(arg))
    if (script >= 0) return commandEnds(args[script + 1] ?? '', depth + 1)
  }
  if (program === 'cd') return [{ rule: 'folder', program }]
  if (QUIET.has(program) || program === 'set') return []
  if (SEARCH.has(program)) return [{ rule: 'search', program }]
  if (DIFF.has(program)) return [{ rule: 'diff', program }]
  if (program === 'test' || program === '[' || program === '[[') return [{ rule: 'condition' }]
  if (program === 'printenv') return [{ rule: 'setting', program }]
  if (program === 'pgrep' || program === 'pkill' || program === 'pidof')
    return [{ rule: 'process', program }]
  if (program === 'systemctl' && flagged(args, 'is-active', 'is-enabled'))
    return [{ rule: 'service', program }]
  if (/^(?:npm|pnpm)$/u.test(program) && args[0] === 'outdated')
    return [{ rule: 'outdated', program }]
  if (program === 'git') return [gitEnd(args)]
  if (program === 'find' && args.some((arg) => /^-(?:exec|ok|delete)/u.test(arg))) return [UNKNOWN]
  // `sed -i` changes files.
  if (program === 'sed' && args.some((arg) => /^(?:-\w*i|--in-place)/u.test(arg)))
    return [{ rule: 'work', program }]
  if (LOOK.has(program)) return [{ rule: 'look', program }]
  if (WORK.has(program)) return [{ rule: 'work', program }]
  // The script a shell runs, or the program and what it was asked to do.
  const named = SHELL.test(program) ? args.slice(0, 1) : [program, args[0] ?? '']
  return [
    named.some((name) => !name.startsWith('-') && CHECK.test(name)) ? { rule: 'work' } : UNKNOWN,
  ]
}

/** Follows a command line's structure to the commands that can have ended it. */
function readEnds(line: readonly Token[], depth: number): readonly CommandEnd[] {
  let at = 0
  // Every command, for a script that stops at the first one that fails.
  const all: CommandEnd[] = []
  let stops = false
  let leaves = false

  const op = () => {
    const token = line[at]
    return token && 'op' in token ? token.op : undefined
  }
  const word = () => {
    const token = line[at]
    return token && 'word' in token ? token.word : undefined
  }
  const expect = (value: string) => {
    if (word() !== value && op() !== value) throw new Unread()
    at += 1
  }

  /** The commands up to one of `until`, which stays unread. Its code is its last command's. */
  function list(...until: string[]): readonly CommandEnd[] {
    let last: readonly CommandEnd[] = []
    for (;;) {
      while (op() === ';' || op() === '&') at += 1
      if (at >= line.length || until.includes(word() ?? op() ?? '')) return last
      last = chain()
      // A command left running hands back 0.
      if (op() === '&') last = []
      else if (at < line.length && op() !== ';' && !until.includes(word() ?? op() ?? ''))
        throw new Unread()
    }
  }

  function chain(): readonly CommandEnd[] {
    let ends = pipe()
    while (op() === '&&' || op() === '||') {
      const both = op() === '&&'
      at += 1
      while (op() === ';') at += 1
      const next = pipe()
      ends = both ? [...ends, ...next] : next
    }
    return ends
  }

  function pipe(): readonly CommandEnd[] {
    const turned = word() === '!'
    if (turned) at += 1
    let ends = command()
    while (op() === '|') {
      at += 1
      while (op() === ';') at += 1
      ends = command()
    }
    return turned ? [UNKNOWN] : ends
  }

  function command(): readonly CommandEnd[] {
    if (op() === '(') {
      at += 1
      const ends = list(')')
      expect(')')
      return ends
    }
    switch (word()) {
      case undefined:
        throw new Unread()
      case '{': {
        at += 1
        const ends = list('}')
        expect('}')
        return ends
      }
      case 'for':
      case 'select':
        while (at < line.length && op() !== ';') at += 1
        while (op() === ';') at += 1
        return body()
      case 'while':
      case 'until':
        at += 1
        list('do')
        return body()
      case 'if': {
        const ends: CommandEnd[] = []
        do {
          at += 1
          list('then')
          expect('then')
          ends.push(...list('elif', 'else', 'fi'))
        } while (word() === 'elif')
        if (word() === 'else') {
          at += 1
          ends.push(...list('fi'))
        }
        expect('fi')
        return ends
      }
      case '[[':
        while (at < line.length && word() !== ']]') at += 1
        expect(']]')
        all.push({ rule: 'condition' })
        return [{ rule: 'condition' }]
      case 'case':
      case 'function':
        throw new Unread()
    }
    const given: string[] = []
    for (let next = word(); next !== undefined; next = word()) {
      given.push(next)
      at += 1
    }
    // `name() { … }`
    if (op() === '(') throw new Unread()
    if (given[0] === 'exit' || given[0] === 'return') {
      leaves = true
      return [UNKNOWN]
    }
    if (given[0] === 'set' && given.some((arg) => /^-\w*e|^(?:errexit|pipefail)$/u.test(arg)))
      stops = true
    const ends = commandEnd(given, depth)
    all.push(...ends)
    return ends
  }

  function body(): readonly CommandEnd[] {
    expect('do')
    const ends = list('done')
    expect('done')
    return ends
  }

  const ends = list()
  return stops ? all : leaves ? [...ends, UNKNOWN] : ends
}

/** Longer than this, a command line is not read. */
const LINE_LIMIT = 65_536

/** The commands that can have given a command line its exit code. */
export function commandEnds(command: string, depth = 0): readonly CommandEnd[] {
  if (depth > 3 || command.length > LINE_LIMIT) return [UNKNOWN]
  try {
    const seen = new Map<string, CommandEnd>()
    for (const end of readEnds(tokens(command), depth))
      seen.set(`${end.rule} ${end.program ?? ''}`, end)
    return [...seen.values()]
  } catch (error) {
    if (error instanceof Unread) return [UNKNOWN]
    throw error
  }
}

const TEXT_CODE =
  /^\s*(?:\[error\] )?(?:(?:command|process) exited with (?:exit )?code|exit code:?)\s+(-?\d+)\b/iu
const MISSING =
  /^(?:\S*sh: (?:line )?\d+: )?(?:\S*\/)?([\w-]+): .*(?:No such file or directory|cannot find the)/gmu
/** `cd: no such file or directory: src`, as zsh says it. */
const NO_FOLDER = /\bcd:(?:\d+:)? .*(?:no such file|not a directory)/iu
/** How many lines from either end a harness writes the code on. */
const EDGE = 8
/** A last command's complaint is at the end of the output. */
const TAIL = 8_000

/** The exit code a command's output reports, in the harness's own field or in its words. */
export function exitReport(output: string | undefined): ExitReport | undefined {
  const text = callOutputText(output)
  let code = callExitCode(output)
  if (code === undefined && text !== undefined) {
    const lines = text.split('\n').filter((line) => line.trim().length > 0)
    // Claude Code starts with it, Pi ends with it, Codex and Gemini put it among their own lines.
    for (const line of [lines[0], ...lines.slice(-EDGE).toReversed(), ...lines.slice(0, EDGE)]) {
      const found = line === undefined ? null : TEXT_CODE.exec(line)
      if (found) {
        code = Number(found[1])
        break
      }
    }
  }
  if (code === undefined) return undefined
  const tail = text?.slice(-TAIL) ?? ''
  const missing = new Set(Array.from(tail.matchAll(MISSING), (match) => match[1]!))
  if (NO_FOLDER.test(tail)) missing.add('cd')
  // Only programs this module knows: anything else is the output's own text.
  const known = [...missing].filter((name) => name === 'cd' || LOOK.has(name) || SEARCH.has(name))
  return { code, ...(known.length > 0 ? { missing: known } : {}) }
}

/** What a code other than 0 says. Nothing when the command failed. */
export function exitMeaning(
  ends: readonly CommandEnd[],
  report: ExitReport
): ExitMeaning | undefined {
  const { code, missing = [] } = report
  if (code === 0) return undefined
  const absent = (end: CommandEnd) => end.program !== undefined && missing.includes(end.program)
  if (ends.some((end) => end.rule === 'folder' && absent(end))) return undefined
  if (
    code < 126 &&
    ends.some((end) => (end.rule === 'look' || end.rule === 'search') && absent(end))
  )
    return { type: 'answer', words: 'Not found' }

  const answers = new Set<string>()
  let unknown = false
  for (const { rule } of ends) {
    if (rule === 'folder') continue
    if (rule === 'work') return undefined
    if (rule === 'look' || rule === 'unknown') {
      // The shell's own codes: not found, not allowed to run, stopped by a signal.
      if (code >= 126 || code < 0) return undefined
      unknown = true
      continue
    }
    const answer = (ANSWERS[rule] as Readonly<Record<number, string>>)[code]
    if (answer === undefined) return undefined
    answers.add(answer)
  }
  if (!unknown && answers.size === 1) return { type: 'answer', words: [...answers][0]! }
  if (code >= 126 || code < 0) return undefined
  return { type: !unknown && answers.size > 1 ? 'answer' : 'unknown', words: `exit ${code}` }
}
