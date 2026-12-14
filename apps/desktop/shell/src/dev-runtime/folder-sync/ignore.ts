// `.gitignore` rules for a folder that is not a git checkout (adea#317, Files mode). A checkout's
// file list comes from git itself (`git ls-files`), which also reads `.git/info/exclude` and the
// person's global excludes; a plain folder has only its `.gitignore` files, read here with git's
// own pattern rules (gitignore(5)): blank lines and `#` comments skipped, `!` re-includes, a
// trailing `/` matches directories only, a pattern with a `/` before its end is anchored to the
// `.gitignore`'s directory, `*` and `?` stay inside one segment, `**` spans segments, `[...]` is a
// class, and the last matching rule wins. A directory that is ignored is never entered, so a file
// inside it cannot be re-included (git's rule too).

export type IgnoreRule = Readonly<{
  /** The directory the `.gitignore` sits in, relative to the folder ('' for the folder itself). */
  base: string
  regex: RegExp
  negate: boolean
  directoryOnly: boolean
}>

/** Turns one glob into a regular expression over a path relative to the rule's base. */
function globSource(glob: string): string {
  let out = ''
  for (let index = 0; index < glob.length; index++) {
    const char = glob[index]!
    if (char === '\\' && index + 1 < glob.length) {
      out += escapeRegex(glob[++index]!)
      continue
    }
    if (char === '*') {
      if (glob[index + 1] === '*') {
        const before = index === 0 || glob[index - 1] === '/'
        const after = index + 2 === glob.length || glob[index + 2] === '/'
        if (before && after) {
          index++
          if (glob[index + 1] === '/') {
            // `**/`: zero or more whole directories.
            index++
            out += '(?:.*/)?'
          } else {
            // A trailing `**`: everything inside.
            out += '.*'
          }
          continue
        }
      }
      out += '[^/]*'
      continue
    }
    if (char === '?') {
      out += '[^/]'
      continue
    }
    if (char === '[') {
      const close = glob.indexOf(']', index + 2)
      if (close !== -1) {
        let body = glob.slice(index + 1, close)
        if (body.startsWith('!')) body = `^${body.slice(1)}`
        out += `[${body.replace(/\\/g, '\\\\')}]`
        index = close
        continue
      }
    }
    out += escapeRegex(char)
  }
  return out
}

function escapeRegex(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')
}

/** The rules of one `.gitignore`, read from its text. */
export function parseGitignore(text: string, base: string): IgnoreRule[] {
  const rules: IgnoreRule[] = []
  for (const raw of text.split(/\r?\n/)) {
    // Trailing spaces are dropped unless escaped.
    let line = raw.replace(/(?<!\\)\s+$/, '')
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
    const source = globSource(line)
    rules.push({
      base,
      regex: new RegExp(anchored ? `^${source}$` : `^(?:.*/)?${source}$`),
      negate,
      directoryOnly,
    })
  }
  return rules
}

/** Whether `path` (relative to the folder) is ignored by `rules`, read in order. */
export function isIgnored(rules: readonly IgnoreRule[], path: string, directory: boolean): boolean {
  let ignored = false
  for (const rule of rules) {
    if (rule.directoryOnly && !directory) continue
    let relative: string
    if (rule.base === '') relative = path
    else if (path.startsWith(`${rule.base}/`)) relative = path.slice(rule.base.length + 1)
    else continue
    if (rule.regex.test(relative)) ignored = !rule.negate
  }
  return ignored
}
