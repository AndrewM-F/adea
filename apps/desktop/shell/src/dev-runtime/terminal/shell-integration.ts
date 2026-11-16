// Adea's authenticated shell wrapper for zsh, bash and fish.
//
// Clean-room: written against the documented startup-file order of each shell
// and the OSC 133/7 conventions. No donor terminal's scripts, hook names or
// payload formats are used.
//
// The wrapper never edits a startup file. Each shell is pointed at a small
// owner-only directory instead (zsh: ZDOTDIR, bash: --init-file, fish:
// --init-command), and the wrapper sources the person's own files from there
// in the order the shell itself would. After their files run it adds the
// hooks, and in Adea view it clears the prompt (Adea draws its own).
//
// Every hook event carries the terminal's key and a counter:
//   ESC ] 6973 ; <key> ; <counter> ; <kind> ; <payload> BEL
// The key is HMAC(host secret, terminal id). The shell reads it from an
// owner-only file into an unexported variable, so programs the shell runs
// never see it, and it only ever travels inside the PTY toward the host. The
// host checks key and counter on every event, strips every 6973 and 6974
// sequence from the stream (so a program's output can never forge one), and
// re-emits each verified event to the renderer as
//   ESC ] 6974 ; <kind> ; <payload> BEL
// The renderer trusts 6974 only because nothing else can reach it.
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import type { ShellKind } from './shells'

/**
 * String.raw that also turns an escaped \${ back into ${: the scripts keep
 * their shell parameter expansions while ${...} still interpolates on purpose.
 */
function sh(strings: TemplateStringsArray, ...values: unknown[]): string {
  return String.raw(strings, ...values).replaceAll('\\${', '${')
}

/** The prompt the wrapper leaves in place. */
export type PromptMode = 'adea' | 'shell'

/** Event kinds the wrapper sends. */
const EVENT_KINDS = ['S', 'A', 'C', 'D', 'P', 'G', 'N'] as const
type ShellEventKind = (typeof EVENT_KINDS)[number]

export function integratedShell(kind: ShellKind): kind is 'zsh' | 'bash' | 'fish' {
  return kind === 'zsh' || kind === 'bash' || kind === 'fish'
}

// ── Wrapper scripts ─────────────────────────────────────────────────────────
// Leading spaces keep every line out of interactive history.

const ZSH_HOOKS = sh`
 _adea_key="$(<"$ADEA_SHELL_KEY_FILE")" 2>/dev/null
 builtin unset ADEA_SHELL_KEY_FILE
 if [[ -n "$_adea_key" ]]; then
  typeset -gi _adea_n=0 _adea_running=0
  typeset -g _adea_mode="$ADEA_PROMPT_MODE"
  _adea_emit() { (( ++_adea_n )); builtin printf '\e]6973;%s;%d;%s;%s\a' "$_adea_key" $_adea_n "$1" "\${2//[[:cntrl:]]/ }"; }
  _adea_branch() { command git symbolic-ref --short -q HEAD 2>/dev/null || command git rev-parse --short -q HEAD 2>/dev/null; }
  _adea_node() {
   [[ "$PATH" == "$_adea_node_path" ]] && return
   _adea_node_path="$PATH"
   if (( $+commands[node] )); then _adea_emit N "$(command node --version 2>/dev/null)"; else _adea_emit N ""; fi
  }
  _adea_precmd() {
   local s=$?
   if (( _adea_running )); then
    _adea_emit D $s; _adea_running=0
    # ADEA view: one blank row after the output, the space between two command blocks.
    [[ "$_adea_mode" == adea ]] && builtin printf '\n'
   fi
   _adea_emit P "$PWD"
   _adea_emit G "$(_adea_branch)"
   _adea_node
   _adea_emit A ""
  }
  _adea_preexec() { _adea_running=1; _adea_emit C "$1"; }
  _adea_blank_prompt() { PS1=''; RPS1=''; RPROMPT=''; }
  typeset -ga precmd_functions preexec_functions
  precmd_functions=(_adea_precmd \${precmd_functions:#_adea_precmd})
  preexec_functions+=(_adea_preexec)
  if [[ "$ADEA_PROMPT_MODE" == adea ]]; then precmd_functions+=(_adea_blank_prompt); fi
  _adea_emit S "zsh;$ADEA_PROMPT_MODE"
 fi
 builtin unset ADEA_PROMPT_MODE
`

/** zsh reads $ZDOTDIR/.zshenv, .zprofile, .zshrc, .zlogin; each one hands over to the person's own. */
function zshFile(name: '.zshenv' | '.zprofile' | '.zshrc' | '.zlogin'): string {
  const own = sh`
 _adea_dir="$ZDOTDIR"
 ZDOTDIR="\${ADEA_USER_ZDOTDIR:-$HOME}"
 [[ -r "$ZDOTDIR/${name}" ]] && builtin source "$ZDOTDIR/${name}"
 ADEA_USER_ZDOTDIR="$ZDOTDIR"
`
  const restore = sh`
 if [[ -n "$ADEA_ZDOTDIR_WAS_SET" || "$ADEA_USER_ZDOTDIR" != "$HOME" ]]; then
  builtin export ZDOTDIR="$ADEA_USER_ZDOTDIR"
 else
  builtin unset ZDOTDIR
 fi
 builtin unset ADEA_USER_ZDOTDIR ADEA_ZDOTDIR_WAS_SET _adea_dir
`
  const handBack = `\n ZDOTDIR="$_adea_dir"\n`
  if (name === '.zshrc') {
    // A shell started without -l reads no .zlogin, so .zshrc finishes the hand-back itself.
    return `# Adea shell integration. Your own files load unchanged.\n${own}${ZSH_HOOKS}\n if [[ -o login ]]; then${handBack} else${restore} fi\n`
  }
  if (name === '.zlogin') return `# Adea shell integration.\n${own}${restore}`
  return `# Adea shell integration.\n${own}${handBack}`
}

const BASH_INIT = sh`# Adea shell integration. Your own files load unchanged.
 if [[ "$ADEA_SHELL_LOGIN" == 1 ]]; then
  [[ -r /etc/profile ]] && builtin source /etc/profile
  if [[ -r "$HOME/.bash_profile" ]]; then builtin source "$HOME/.bash_profile"
  elif [[ -r "$HOME/.bash_login" ]]; then builtin source "$HOME/.bash_login"
  elif [[ -r "$HOME/.profile" ]]; then builtin source "$HOME/.profile"
  fi
 else
  [[ -r "$HOME/.bashrc" ]] && builtin source "$HOME/.bashrc"
 fi
 builtin unset ADEA_SHELL_LOGIN
 _adea_key="$(< "$ADEA_SHELL_KEY_FILE")" 2>/dev/null
 builtin unset ADEA_SHELL_KEY_FILE
 if [[ -n "$_adea_key" ]]; then
  _adea_n=0; _adea_running=0; _adea_ready=0; _adea_mode="$ADEA_PROMPT_MODE"
  _adea_emit() { _adea_n=$((_adea_n + 1)); local p="$2"; p="\${p//[[:cntrl:]]/ }"; builtin printf '\e]6973;%s;%d;%s;%s\a' "$_adea_key" "$_adea_n" "$1" "$p"; }
  _adea_branch() { command git symbolic-ref --short -q HEAD 2>/dev/null || command git rev-parse --short -q HEAD 2>/dev/null; }
  _adea_precmd() {
   local s=$?
   _adea_ready=0
   if [[ $_adea_running == 1 ]]; then
    _adea_emit D "$s"; _adea_running=0
    [[ "$_adea_mode" == adea ]] && builtin printf '\n'
   fi
   _adea_emit P "$PWD"
   _adea_emit G "$(_adea_branch)"
   _adea_node
   return $s
  }
  _adea_node() {
   [[ "$PATH" == "$_adea_node_path" ]] && return
   _adea_node_path="$PATH"
   if builtin type -P node >/dev/null 2>&1; then _adea_emit N "$(command node --version 2>/dev/null)"; else _adea_emit N ""; fi
  }
  _adea_prompt_ready() {
   if [[ "$_adea_mode" == adea ]]; then PS1=''; fi
   _adea_emit A ""
   _adea_ready=1
  }
  _adea_commandline() {
   local line
   line="$(HISTTIMEFORMAT= builtin history 1)"
   line="\${line#"\${line%%[![:space:]]*}"}"
   line="\${line#*[[:space:]]}"
   line="\${line#"\${line%%[![:space:]]*}"}"
   builtin printf '%s' "$line"
  }
  _adea_preexec() {
   [[ $_adea_ready == 1 ]] || return 0
   [[ -n "\${COMP_LINE-}" ]] && return 0
   _adea_ready=0
   _adea_running=1
   _adea_emit C "$(_adea_commandline)"
  }
  if [[ -n "$(builtin declare -F __bp_preexec_invoke_exec)" ]]; then
   # bash-preexec is already loaded: join its hook lists instead of taking the DEBUG trap.
   _adea_bp_precmd() { _adea_precmd; _adea_prompt_ready; }
   _adea_bp_preexec() { _adea_ready=1; _adea_running=1; _adea_emit C "$1"; }
   precmd_functions=(_adea_bp_precmd "\${precmd_functions[@]}")
   preexec_functions+=(_adea_bp_preexec)
  else
   _adea_previous_debug="$(builtin trap -p DEBUG)"
   if [[ -n "$_adea_previous_debug" ]]; then
    _adea_previous_debug="\${_adea_previous_debug#trap -- }"
    _adea_previous_debug="\${_adea_previous_debug% DEBUG}"
    builtin eval "_adea_previous_debug=$_adea_previous_debug"
   fi
   _adea_debug() {
    case "$BASH_COMMAND" in _adea_*) ;; *) _adea_preexec ;; esac
    if [[ -n "$_adea_previous_debug" ]]; then builtin eval "$_adea_previous_debug"; fi
   }
   builtin trap '_adea_debug' DEBUG
   if [[ "$(builtin declare -p PROMPT_COMMAND 2>/dev/null)" == "declare -a"* ]]; then
    PROMPT_COMMAND=(_adea_precmd "\${PROMPT_COMMAND[@]}" _adea_prompt_ready)
   else
    PROMPT_COMMAND="_adea_precmd\${PROMPT_COMMAND:+; $PROMPT_COMMAND}; _adea_prompt_ready"
   fi
  fi
  _adea_emit S "bash;$_adea_mode"
 fi
 builtin unset ADEA_PROMPT_MODE
`

const FISH_INIT = sh`# Adea shell integration. Your own config has already loaded unchanged.
if test -r "$ADEA_SHELL_KEY_FILE"
    read -g __adea_key < "$ADEA_SHELL_KEY_FILE"
end
set -e ADEA_SHELL_KEY_FILE
if test -n "$__adea_key"
    set -g __adea_n 0
    set -g __adea_running 0
    set -g __adea_mode "$ADEA_PROMPT_MODE"
    function __adea_emit
        set -g __adea_n (math $__adea_n + 1)
        set -l payload (string replace -ra '[[:cntrl:]]' ' ' -- "$argv[2]")
        printf '\e]6973;%s;%d;%s;%s\a' $__adea_key $__adea_n $argv[1] "$payload"
    end
    function __adea_postexec --on-event fish_postexec
        set -l s $status
        set -g __adea_running 0
        __adea_emit D $s
        if test "$__adea_mode" = adea
            printf '\n'
        end
    end
    function __adea_preexec --on-event fish_preexec
        set -g __adea_running 1
        __adea_emit C "$argv[1]"
    end
    function __adea_prompt --on-event fish_prompt
        __adea_emit P "$PWD"
        set -l branch (command git symbolic-ref --short -q HEAD 2>/dev/null; or command git rev-parse --short -q HEAD 2>/dev/null)
        __adea_emit G "$branch"
        if test "$PATH" != "$__adea_node_path"
            set -g __adea_node_path "$PATH"
            if command -q node
                __adea_emit N (command node --version 2>/dev/null)
            else
                __adea_emit N ""
            end
        end
        __adea_emit A ""
    end
    if test "$ADEA_PROMPT_MODE" = adea
        function fish_prompt; end
        function fish_right_prompt; end
        function fish_mode_prompt; end
    end
    __adea_emit S "fish;$ADEA_PROMPT_MODE"
end
set -e ADEA_PROMPT_MODE
`

const FILES: ReadonlyArray<readonly [string, string]> = [
  ['zsh/.zshenv', zshFile('.zshenv')],
  ['zsh/.zprofile', zshFile('.zprofile')],
  ['zsh/.zshrc', zshFile('.zshrc')],
  ['zsh/.zlogin', zshFile('.zlogin')],
  ['bash/init.bash', BASH_INIT],
  ['fish/init.fish', FISH_INIT],
]

/** The wrapper files by relative path (exported for tests). */
export function wrapperFiles(): ReadonlyArray<readonly [string, string]> {
  return FILES
}

// ── Installation and keys ────────────────────────────────────────────────────

export type ShellIntegration = Readonly<{
  /** The launch for one terminal: argv and the env to add. Null when the shell has no wrapper. */
  launch(input: {
    terminalId: string
    shellPath: string
    kind: ShellKind
    promptMode: PromptMode
    env?: Readonly<Record<string, string | undefined>>
  }): { argv: string[]; env: Record<string, string> } | null
  /** The terminal's key (HMAC of the host secret and the terminal id). */
  keyFor(terminalId: string): string
  /** Removes the terminal's key file once its terminal is gone. */
  forget(terminalId: string): void
}>

function writeOwnerOnly(path: string, contents: string): void {
  writeFileSync(path, contents, { mode: 0o600 })
  chmodSync(path, 0o600)
}

function ownerOnlyDir(path: string): void {
  mkdirSync(path, { recursive: true, mode: 0o700 })
  chmodSync(path, 0o700)
}

/**
 * Installs the wrapper under `<runtimeRoot>/shell-integration`, content
 * addressed so an app update never edits files a running shell may still read.
 */
export function createShellIntegration(runtimeRoot: string): ShellIntegration {
  const root = join(runtimeRoot, 'shell-integration')
  ownerOnlyDir(root)
  const digest = createHash('sha256')
  for (const [path, contents] of FILES)
    digest.update(path).update('\0').update(contents).update('\0')
  const version = digest.digest('hex').slice(0, 16)
  const dir = join(root, version)
  for (const [path, contents] of FILES) {
    const target = join(dir, path)
    if (existsSync(target) && readFileSync(target, 'utf8') === contents) continue
    ownerOnlyDir(join(target, '..'))
    writeOwnerOnly(target, contents)
  }
  const secretPath = join(root, 'secret')
  let secret: Buffer
  try {
    secret = readFileSync(secretPath)
    if (secret.length < 32) throw new Error('short secret')
  } catch {
    secret = randomBytes(32)
    writeFileSync(secretPath, secret, { mode: 0o600 })
    chmodSync(secretPath, 0o600)
  }
  const keysDir = join(root, 'keys')
  ownerOnlyDir(keysDir)
  const keyFor = (terminalId: string) =>
    createHmac('sha256', secret).update(`adea.terminal:${terminalId}`).digest('hex').slice(0, 32)
  const keyPath = (terminalId: string) => join(keysDir, terminalId.replace(/[^0-9a-f-]/gi, ''))

  return {
    keyFor,
    forget(terminalId) {
      rmSync(keyPath(terminalId), { force: true })
    },
    launch({ terminalId, shellPath, kind, promptMode, env = {} }) {
      if (!integratedShell(kind)) return null
      const path = keyPath(terminalId)
      writeOwnerOnly(path, `${keyFor(terminalId)}\n`)
      const common = { ADEA_SHELL_KEY_FILE: path, ADEA_PROMPT_MODE: promptMode }
      if (kind === 'zsh') {
        const userZdotdir = env.ZDOTDIR
        return {
          argv: [shellPath, '-l'],
          env: {
            ...common,
            ZDOTDIR: join(dir, 'zsh'),
            ADEA_USER_ZDOTDIR: userZdotdir ?? env.HOME ?? '',
            ...(userZdotdir !== undefined ? { ADEA_ZDOTDIR_WAS_SET: '1' } : {}),
          },
        }
      }
      if (kind === 'bash') {
        return {
          argv: [shellPath, '--init-file', join(dir, 'bash', 'init.bash'), '-i'],
          env: { ...common, ADEA_SHELL_LOGIN: '1' },
        }
      }
      return {
        argv: [shellPath, '-l', '--init-command', `source ${join(dir, 'fish', 'init.fish')}`],
        env: common,
      }
    },
  }
}

// ── Stream filter ────────────────────────────────────────────────────────────

const ESC = 0x1b
const BEL = 0x07
const PREFIX = [ESC, 0x5d, 0x36, 0x39, 0x37] // ESC ] 6 9 7
const MAX_SEQUENCE = 4096
const MAX_PAYLOAD = 2048

export type VerifiedShellEvent = Readonly<{ kind: ShellEventKind; payload: string }>

/**
 * The working directory relative to the worktree root, for the renderer's Files tree: '.' is the
 * root, '' is outside it. The host writes this event itself after each verified P; a shell can
 * never send one (W is not a wrapper event kind).
 */
export function worktreeRelativeCwd(cwd: string, root: string): string {
  const base = root.length > 1 ? root.replace(/\/+$/, '') : root
  if (cwd === base || cwd === `${base}/`) return '.'
  if (!cwd.startsWith(`${base}/`)) return ''
  const relative = cwd.slice(base.length + 1).replace(/\/+$/, '')
  return relative.split('/').some((segment) => segment === '..' || segment === '') ? '' : relative
}

const textDecoder = new TextDecoder('utf-8', { fatal: false })
const textEncoder = new TextEncoder()

function sanitize(text: string): string {
  // oxlint-disable-next-line no-control-regex
  return text.replace(/[\x00-\x1f\x7f-\x9f]/g, ' ').slice(0, MAX_PAYLOAD)
}

/** The sequence the renderer receives for one verified event. */
export function encodeVerifiedEvent(
  event: VerifiedShellEvent | Readonly<{ kind: 'W'; payload: string }>
): Uint8Array {
  return textEncoder.encode(`\x1b]6974;${event.kind};${sanitize(event.payload)}\x07`)
}

function keysMatch(expected: string, actual: string): boolean {
  const a = Buffer.from(expected)
  const b = Buffer.from(actual)
  return a.length === b.length && timingSafeEqual(a, b)
}

/**
 * One filter per stream. Every OSC 6973 and 6974 sequence is removed; a 6973
 * whose key matches and whose counter moves forward comes back out as a 6974
 * at the same place in the stream. All other bytes pass through unchanged.
 */
export function createShellEventFilter(
  key: string | null,
  /** Called with each verified event, in stream order. */
  onEvent?: (event: VerifiedShellEvent) => void,
  /** The terminal's worktree root: each verified P is followed by a W event relative to it. */
  worktreeRoot?: string
): {
  filter(bytes: Uint8Array): Uint8Array
  /** Bytes still held while a sequence may be ours. */
  pending(): number
} {
  let held: number[] = []
  /** 0: outside, 1: matching the prefix, 2: inside one of ours, 3: dropping an oversize one. */
  let state = 0
  let lastCounter = -1
  let sawEscInside = false

  function verify(body: number[]): Uint8Array | null {
    // body is everything after "ESC ] 697" up to the terminator.
    const text = textDecoder.decode(Uint8Array.from(body))
    if (!text.startsWith('3;') || key === null) return null
    const parts = text.slice(2).split(';')
    if (parts.length < 4) return null
    const [eventKey, counterText, kind] = parts
    const payload = parts.slice(3).join(';')
    if (!eventKey || !keysMatch(key, eventKey)) return null
    if (!counterText || !/^\d{1,12}$/.test(counterText)) return null
    const counter = Number(counterText)
    if (counter <= lastCounter) return null
    if (!(EVENT_KINDS as readonly string[]).includes(kind ?? '')) return null
    lastCounter = counter
    const event = { kind: kind as ShellEventKind, payload }
    onEvent?.(event)
    const encoded = encodeVerifiedEvent(event)
    if (event.kind !== 'P' || worktreeRoot === undefined || !payload.startsWith('/')) return encoded
    const relative = encodeVerifiedEvent({
      kind: 'W',
      payload: worktreeRelativeCwd(payload, worktreeRoot),
    })
    const both = new Uint8Array(encoded.length + relative.length)
    both.set(encoded)
    both.set(relative, encoded.length)
    return both
  }

  return {
    pending: () => held.length,
    filter(bytes) {
      if (state === 0 && !bytes.includes(ESC)) return bytes
      const out: number[] = []
      const flushHeld = () => {
        for (const byte of held) out.push(byte)
        held = []
      }
      for (let index = 0; index < bytes.length; index++) {
        const byte = bytes[index]!
        if (state === 0) {
          if (byte === ESC) {
            held = [byte]
            state = 1
          } else out.push(byte)
          continue
        }
        if (state === 1) {
          const position = held.length
          if (position < PREFIX.length) {
            if (byte === PREFIX[position]) {
              held.push(byte)
              continue
            }
          } else if (byte === 0x33 || byte === 0x34) {
            // ESC ] 6973 or 6974: ours from here on.
            held.push(byte)
            state = 2
            sawEscInside = false
            continue
          }
          // Not ours: give the held bytes back and look at this byte afresh.
          flushHeld()
          state = 0
          index--
          continue
        }
        // Inside (2) or dropping (3) one of our sequences.
        if (sawEscInside) {
          sawEscInside = false
          if (byte === 0x5c) {
            // ESC \ ends it.
            const body = held.slice(PREFIX.length)
            const event = state === 2 ? verify(body) : null
            if (event) for (const b of event) out.push(b)
            held = []
            state = 0
            continue
          }
          // ESC followed by anything else cancels the sequence; that ESC starts a new one.
          held = [ESC]
          state = 1
          index--
          continue
        }
        if (byte === BEL) {
          const body = held.slice(PREFIX.length)
          const event = state === 2 ? verify(body) : null
          if (event) for (const b of event) out.push(b)
          held = []
          state = 0
          continue
        }
        if (byte === 0x18 || byte === 0x1a) {
          // CAN and SUB abort a control string.
          held = []
          state = 0
          continue
        }
        if (byte === ESC) {
          sawEscInside = true
          continue
        }
        if (state === 2) {
          held.push(byte)
          if (held.length > MAX_SEQUENCE) {
            held = PREFIX.slice()
            state = 3
          }
        }
      }
      return Uint8Array.from(out)
    },
  }
}
