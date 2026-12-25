// What a terminal app's window title (OSC 0/2) adds to its name: the file Neovim has open, the
// folder Yazi shows, the task an agent is on. A pane already shows the app's mark and name, so the
// app's own name, a shell's `user@host: ~` and a bare spinner are stripped and only the rest stays.

/** The longest window title a tab or pane header shows. */
export const WINDOW_TITLE_MAX_LENGTH = 80

/** Separators apps put between their name and what they show: `main.ts - NVIM`, `Yazi: ~/src`. */
const SEPARATOR = String.raw`\s*[-–—:|·•»]\s*`

const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, String.raw`\$&`)

/** A title without the spinner or status glyph in front (`✳ Fixing the login`, `⠋ Working`). */
export const withoutTitleSpinner = (title: string): string =>
  title.replace(/^[^\p{L}\p{N}~/.([{"'@#$_\\]+\s*/u, '')

/**
 * The part of a window title worth showing beside the app's name, or undefined when the title says
 * nothing more (it is empty, the app's own name, or the shell's default).
 *
 * `names` are what the app is called here: its display name, its catalog id, the process name and
 * the command word (`Neovim`, `neovim`, `nvim`). Matching ignores case.
 */
export function windowTitleDetail(
  title: string | undefined,
  names: readonly (string | undefined)[]
): string | undefined {
  if (!title) return undefined
  // Control and format characters never reach a label; runs of space collapse.
  // oxlint-disable-next-line no-control-regex
  let text = title.replace(/[\x00-\x1f\x7f-\x9f​-‏‪-‮⁦-⁩]/g, ' ')
  text = text.replace(/\s+/g, ' ').trim()
  text = withoutTitleSpinner(text)
  if (!text) return undefined
  // The shell's default: `user@host: ~/src`, `user@host ~`, `MINGW64:/c/work`.
  if (/^[\w.-]+@[\w.-]+(?::|\s|$)/.test(text) || /^MINGW(?:32|64):/.test(text)) return undefined
  const known = [...new Set(names.filter((name): name is string => !!name && name.length > 1))]
  // Longest names first, so `Claude Code` goes before `claude`.
  known.sort((a, b) => b.length - a.length)
  for (let pass = 0; pass < 2; pass++)
    for (const name of known) {
      const word = escape(name)
      text = text
        .replace(new RegExp(`^${word}(?:${SEPARATOR}|\\s+|$)`, 'i'), '')
        .replace(new RegExp(`(?:${SEPARATOR}|\\s+)\\(?${word}\\)?$`, 'i'), '')
        .replace(new RegExp(`^\\(?${word}\\)?$`, 'i'), '')
        .trim()
    }
  // Vim's `main.ts + (~/src/app)`: the folder in brackets and the modified mark go.
  text = text
    .replace(/\s*\((?:~|\/|[A-Za-z]:\\)[^)]*\)$/, '')
    .replace(/\s+[+-]{1,2}$/, '')
    .trim()
  if (!text || /^\[No Name\]$/i.test(text)) return undefined
  // A lone path reads as its last folder or file: `~/src/app/main.ts` is `main.ts`.
  if (!/\s/.test(text) && /[/\\]/.test(text) && !/^[~/\\]$/.test(text)) {
    const last = text
      .replace(/[/\\]+$/, '')
      .split(/[/\\]/)
      .pop()
    if (last) text = last
  }
  if (known.some((name) => name.toLowerCase() === text.toLowerCase())) return undefined
  return text.length > WINDOW_TITLE_MAX_LENGTH
    ? `${text.slice(0, WINDOW_TITLE_MAX_LENGTH - 1).trimEnd()}…`
    : text
}
