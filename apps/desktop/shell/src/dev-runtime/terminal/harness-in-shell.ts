// A harness launched into a terminal (a new session's default harness) runs INSIDE the person's
// login shell, the way they would start it themselves: the terminal's program is the shell with
// Adea's wrapper, and the harness command is typed at its first prompt. Quitting the harness
// (Ctrl+D, /exit) leaves that same shell with the harness's output in its scrollback, instead of
// ending the terminal.
//
// The run still ends when the harness does. The wrapper's verified events (shell-integration.ts)
// say when the shell is ready (A), when the typed command started (C) and how it finished (D, with
// its exit status), so the host observes the harness's exit the way Core observes a program's.
// Nothing here is inferred from output text: an event a program prints cannot pass the key.
import { harnessFamilySpec } from '../discovery/families'
import { createShellEventFilter, type VerifiedShellEvent } from './shell-integration'

/** How long the shell may take to draw its first prompt before the command is typed anyway. */
const HARNESS_SHELL_READY_TIMEOUT_MS = 4000
/**
 * How long a shell whose wrapper has spoken (it started, so its prompt report will come) may take
 * to draw that prompt. A line typed before then can be swallowed by the shell's start-up files:
 * a sandbox guest's login profile draws its banner after `sbx exec` reaches it, and the harness
 * line typed at 4 s showed as text over the banner and never ran (Andrew, Dec 13).
 */
const HARNESS_WRAPPED_READY_TIMEOUT_MS = 60_000

/**
 * One word quoted for the shell's command line. Plain words stay as they are; anything else is
 * single-quoted, each quote and backslash in it escaped between two quoted parts: fish, unlike zsh
 * and bash, reads a backslash inside single quotes as an escape.
 */
export function shellWord(word: string): string {
  if (word !== '' && /^[A-Za-z0-9_@%+=:,./-]+$/.test(word)) return word
  return `'${word.replace(/[\\']/g, (char) => `'\\${char}'`)}'`
}

/**
 * The words before a command that take `unsetEnv` out of its environment, except what the host sets
 * itself. Only names are arguments here, never a value.
 */
function withoutVariables(
  input: Readonly<{ env?: Readonly<Record<string, string>>; unsetEnv?: readonly string[] }>
): string[] {
  const names = (input.unsetEnv ?? []).filter((name) => input.env?.[name] === undefined)
  return names.length > 0 ? ['/usr/bin/env', ...names.flatMap((name) => ['-u', name])] : []
}

/**
 * The command line that starts the harness: its host-built environment as assignments ahead of the
 * command (so it reaches the harness only, not the shell around it), then the executable and its
 * flags. The shell applies them itself: through `env` they would be arguments of a process, which
 * other accounts on the machine can list.
 */
export function harnessCommandLine(input: {
  executable: string
  args?: readonly string[]
  env?: Readonly<Record<string, string>>
  /** Variables the harness must not see, also when the shell's own start-up files set them. */
  unsetEnv?: readonly string[]
}): string {
  const assignments = Object.entries(input.env ?? {}).map(
    ([key, value]) => `${key}=${shellWord(value)}`
  )
  const words = [input.executable, ...(input.args ?? [])].map(shellWord)
  return [...assignments, ...withoutVariables(input), ...words].join(' ')
}

/**
 * The argv and environment of a harness that is the terminal's own program. Herdr Core only adds to
 * its own environment, so `env` takes the unwanted variables out; Windows has no `env`, and there
 * they are emptied, which Claude Code, Codex and Gemini CLI all read as not set.
 */
export function harnessProgram(
  input: Readonly<{
    shell: string
    args?: readonly string[]
    env?: Readonly<Record<string, string>>
    unsetEnv?: readonly string[]
  }>,
  platform: NodeJS.Platform = process.platform
): { argv: string[]; env?: Readonly<Record<string, string>> } {
  const argv = [input.shell, ...(input.args ?? [])]
  const unset = input.unsetEnv ?? []
  if (unset.length > 0 && platform === 'win32')
    return { argv, env: { ...Object.fromEntries(unset.map((name) => [name, ''])), ...input.env } }
  return {
    argv: [...withoutVariables(input), ...argv],
    ...(input.env ? { env: input.env } : {}),
  }
}

/**
 * The longest harness line typed at a prompt, in bytes. A terminal in canonical mode reads at most
 * MAX_CANON bytes a line (1024 on macOS); past it zsh got a line cut mid-string and waited for its
 * closing quote, so the harness never started (Andrew, Dec 18: OpenPencil's `--mcp-config`).
 */
export const HARNESS_TYPED_LINE_MAX_BYTES = 768

/**
 * The line to type for `line`: itself when it fits on one line, else `. <script>` for a script
 * holding it. The script removes itself first and is sourced, so the harness still runs in the
 * prompt's shell and the wrapper's events report its start and exit as they would for the typed
 * line. A line break inside a quoted argument (a harness's first prompt) would be typed as Enter,
 * and the shell's line editor acts on any other control character whatever the quotes say, so a
 * line holding one always goes through the script.
 */
export function typedHarnessLine(
  line: string,
  script: Readonly<{ path: string; write: (content: string) => void }>
): string {
  if (harnessLineFits(line)) return line
  script.write(`rm -f -- ${shellWord(script.path)}\n${line}\n`)
  return `. ${shellWord(script.path)}`
}

/** Whether `line` can be typed as it is: short enough, and no control character in it. */
function harnessLineFits(line: string): boolean {
  return (
    new TextEncoder().encode(line).length <= HARNESS_TYPED_LINE_MAX_BYTES && !/\p{Cc}/u.test(line)
  )
}

/**
 * `typedHarnessLine` for a sandbox's shell: the script is written in the guest by `write`, which
 * answers its path there and makes it remove itself first.
 */
export async function typedGuestHarnessLine(
  line: string,
  write: (line: string) => Promise<string>
): Promise<string> {
  return harnessLineFits(line) ? line : `. ${shellWord(await write(line))}`
}

/** `text` as input to type: its line breaks as `\n`, its tabs, and no other control character. */
export function typedText(text: string): string {
  return text.replace(/\r\n?/g, '\n').replace(/[^\P{Cc}\n\t]/gu, '')
}

/**
 * What types `message` into an agent's own TUI (a follow-up, a review note) and submits it. The
 * TUI reads raw input, not a shell line, so the line limit above does not apply and no script is
 * sourced: a message of more than one line goes in as one bracketed paste (Pi, Claude Code, Codex
 * and OpenCode all read one), so its newlines are not read as Enter; one line is typed as it is.
 * Other control characters are keys to a TUI (interrupt, end of input), so they are left out.
 * The Enter is written apart from the body, after the TUI has taken it.
 */
export function agentMessageInput(message: string): Readonly<{ body: string; submit: string }> {
  const text = typedText(message)
  return { body: /[\n\t]/.test(text) ? `\x1b[200~${text}\x1b[201~` : text, submit: '\r' }
}

/**
 * The command name a harness runs by inside a sandbox: the sandbox has its own install, so never
 * the host's executable path. The harness's family names it first (`claude` for `claude-code`):
 * the host's executable is discovered through links to its real file, and Claude Code's own
 * installer links `claude` to `versions/2.1.346`, a file named for its version (Andrew, Dec 12:
 * the guest ran `env CLAUDE_CODE_NO_FLICKER=1 2.1.346`). Without a family the executable's name
 * (`codex` for `codex.exe`) is used when it is a command's name: one plain word that starts with
 * a letter, never a version. Undefined otherwise.
 */
export function guestHarnessCommand(executable: string, family?: string): string | undefined {
  const named = family !== undefined ? harnessFamilySpec(family)?.executableNames[0] : undefined
  if (named) return named
  const name = (executable.split(/[\\/]/).at(-1) ?? '').replace(/\.(?:exe|cmd|bat|ps1)$/i, '')
  return /^[A-Za-z][A-Za-z0-9._-]{0,63}$/.test(name) ? name : undefined
}

/**
 * Harnesses no Docker kit ships, fetched into the guest the first time one runs there (Pi's
 * standalone release: one archive, no Node). Each extracts to a folder holding the command.
 */
const GUEST_HARNESS_INSTALLS: Readonly<Record<string, { url: string; bin: string }>> = {
  pi: {
    url: 'https://github.com/earendil-works/pi/releases/latest/download/pi-linux-$arch.tar.gz',
    bin: 'pi',
  },
}

/**
 * The line typed in a sandbox for a harness: `command` alone, or, for a harness with a guest
 * install, `command` after putting that install on PATH and fetching it if the guest lacks it.
 */
export function guestHarnessLine(name: string, command: string): string {
  const install = GUEST_HARNESS_INSTALLS[name]
  if (!install) return command
  const dir = `$HOME/.local/share/adea/${name}`
  const installed = `${dir}/installed`
  const bin = `${installed}/${install.bin}`
  const fetch = [
    `arch=$(uname -m | sed 's/x86_64/x64/;s/aarch64/arm64/')`,
    `mkdir -p "${dir}"`,
    `stage=$(mktemp -d "${dir}/.install.XXXXXXXX")`,
    `trap 'rm -rf "$stage"' EXIT`,
    `curl -fsSL "${install.url}" > "$stage/release.tar.gz"`,
    `tar -xzf "$stage/release.tar.gz" -C "$stage"`,
    `test -f "$stage/${install.bin}/${name}" && test -x "$stage/${install.bin}/${name}"`,
    `mkdir -p "${installed}"`,
    // A second launch may have already moved a verified installation into place.
    `{ mv "$stage/${install.bin}" "${installed}/" 2>/dev/null || test -x "${bin}/${name}"; }`,
  ].join(' && ')
  // Keep existing installs on PATH. The subshell clears staging without changing shell traps.
  return `export PATH="${bin}:${dir}/${install.bin}:$PATH"; { command -v ${name} >/dev/null || (${fetch}); } && ${command}`
}

/**
 * The whole line typed at a sandbox pane's prompt for a harness: its command name in the guest
 * (`guestHarnessCommand`), the host's flags, and only the fullscreen switches of the host's
 * environment (`guestEnvKeys`), ahead of the command. Undefined when the harness has
 * no command name.
 */
export function sandboxHarnessLine(input: {
  executable: string
  family?: string
  args?: readonly string[]
  env?: Readonly<Record<string, string>>
  guestEnvKeys: ReadonlySet<string>
}): string | undefined {
  const name = guestHarnessCommand(input.executable, input.family)
  if (!name) return undefined
  const env = Object.fromEntries(
    Object.entries(input.env ?? {}).filter(([key]) => input.guestEnvKeys.has(key))
  )
  // Pi has no Docker kit that can share a sandbox with Claude Code: its standalone release is
  // fetched into the guest the first time it runs there.
  return guestHarnessLine(
    name,
    harnessCommandLine({
      executable: name,
      ...(input.args ? { args: input.args } : {}),
      ...(Object.keys(env).length > 0 ? { env } : {}),
    })
  )
}

export type HarnessShellWatcher = Readonly<{
  /** Raw output of the terminal, as a viewer receives it. */
  onData(bytes: Uint8Array): void
  /** Whether the command was typed and has not been seen to finish. */
  typed(): boolean
  /** Stops watching: the terminal ended or its harness was settled another way. */
  dispose(): void
}>

/**
 * Types `command` once the wrapper reports the shell's first prompt (or after the ready timeout,
 * for a shell whose wrapper said nothing), then reports the exit status of that command when the
 * wrapper says it finished, or shows its next prompt when it reported neither start nor finish.
 * `onEnded` runs at most once; null is a status the wrapper did not say.
 */
export function createHarnessShellWatcher(input: {
  /** The terminal's wrapper key (`ShellIntegration.keyFor`). */
  key: string
  command: string
  write: (text: string) => void
  onEnded: (exitCode: number | null) => void
  /** An earlier app process typed the command: nothing is typed, only its end is awaited. */
  typed?: boolean
  /**
   * Every verified event, in stream order: the host keeps the shell's state (the command running
   * now among it) from these while no pane is attached, so a pane attaching later is told.
   */
  onEvent?: (event: VerifiedShellEvent) => void
  setTimer?: (callback: () => void, ms: number) => () => void
  readyTimeoutMs?: number
  /** The wait for the first prompt once the wrapper has reported anything. */
  wrappedReadyTimeoutMs?: number
}): HarnessShellWatcher {
  const setTimer =
    input.setTimer ??
    ((callback: () => void, ms: number) => {
      const timer = setTimeout(callback, ms)
      return () => clearTimeout(timer)
    })
  let stage: 'waiting' | 'typed' | 'running' | 'done' = input.typed ? 'typed' : 'waiting'
  /** Typed at a prompt the wrapper reported, so what the shell says next is about this command. */
  let atPrompt = input.typed === true
  /** The shell has begun drawing another prompt since. */
  let nextPrompt = false
  const type = (prompted = false) => {
    if (stage !== 'waiting') return
    stage = 'typed'
    atPrompt = prompted
    cancelReady()
    input.write(`${input.command}\r`)
  }
  let cancelReady = input.typed
    ? () => undefined
    : setTimer(() => type(), input.readyTimeoutMs ?? HARNESS_SHELL_READY_TIMEOUT_MS)
  let wrapped = false
  const filter = createShellEventFilter(input.key, (event) => {
    input.onEvent?.(event)
    if (stage === 'done') return
    if (event.kind === 'A' && stage === 'waiting') type(true)
    else if (stage === 'waiting' && !wrapped) {
      // The wrapper is running, so its prompt report will come: wait for it rather than type into
      // start-up files still running.
      wrapped = true
      cancelReady()
      cancelReady = setTimer(
        () => type(),
        input.wrappedReadyTimeoutMs ?? HARNESS_WRAPPED_READY_TIMEOUT_MS
      )
    } else if (event.kind === 'C' && stage === 'typed') stage = 'running'
    else if (event.kind === 'D' && (stage === 'running' || (stage === 'typed' && atPrompt))) {
      stage = 'done'
      const status = /^\d{1,3}$/.test(event.payload.trim()) ? Number(event.payload.trim()) : null
      input.onEnded(status)
    } else if (stage === 'typed' && atPrompt) {
      // A shell whose own hooks swallow the start mark (seen on Arch) reports no finish either. It
      // draws its next prompt, from the folder (P) to ready (A), only once the typed command is
      // over; a prompt merely drawn again repeats A alone.
      if (event.kind === 'P') nextPrompt = true
      else if (event.kind === 'A' && nextPrompt) {
        stage = 'done'
        input.onEnded(null)
      }
    }
  })
  return {
    onData(bytes) {
      if (stage !== 'done') filter.filter(bytes)
    },
    typed: () => stage === 'typed' || stage === 'running',
    dispose() {
      stage = 'done'
      cancelReady()
    },
  }
}
