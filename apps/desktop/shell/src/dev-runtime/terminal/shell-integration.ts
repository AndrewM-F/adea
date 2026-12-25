// Adea's authenticated shell wrapper for zsh, bash, fish and PowerShell.
//
// Clean-room: written against the documented startup-file order of each shell
// and the OSC 133/7 conventions. No donor terminal's scripts, hook names or
// payload formats are used.
//
// The wrapper never edits a startup file. Each shell is pointed at a small
// owner-only directory instead (zsh: ZDOTDIR, bash: --init-file, fish:
// --init-command, PowerShell: -NoExit -Command after its profile), and the
// wrapper sources the person's own files from there in the order the shell
// itself would. After their files run it adds the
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
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'

import type { ShellKind } from './shells'

/**
 * String.raw that also turns an escaped \${ back into ${: the scripts keep
 * their shell parameter expansions while ${...} still interpolates on purpose.
 */
function sh(strings: TemplateStringsArray, ...values: unknown[]): string {
  return String.raw(strings, ...values).replaceAll('\\${', '${')
}

/**
 * Sent when a command ended: what a program that was killed, or quit without cleaning up, left on.
 * Its alternate screen kept its last picture up with no prompt, for every viewer, and mouse and
 * focus reports were typed at the prompt. The cursor is saved first, so leaving an alternate screen
 * that is not on puts it back where it is.
 */
const LEFT_ON = [
  '7',
  '[?1049l',
  ...[1000, 1002, 1003, 1004, 1006, 2026, 2031].map((mode) => `[?${mode}l`),
  '[=0u',
  '[?25h',
]
const RESET_LEFT_ON = LEFT_ON.map((sequence) => `\\e${sequence}`).join('')

/** The prompt the wrapper leaves in place. */
export type PromptMode = 'adea' | 'shell'

/** Event kinds the wrapper sends. */
const EVENT_KINDS = ['S', 'A', 'C', 'D', 'P', 'G', 'N', 'X'] as const
type ShellEventKind = (typeof EVENT_KINDS)[number]

/** Shells the wrapper supports. cmd.exe and the rest run without it (no blocks, no cwd reports). */
export function integratedShell(kind: ShellKind): kind is 'zsh' | 'bash' | 'fish' | 'pwsh' {
  return kind === 'zsh' || kind === 'bash' || kind === 'fish' || kind === 'pwsh'
}

/** Shells whose command line is POSIX-like (a harness command line can be typed at their prompt). */
export function posixIntegratedShell(kind: ShellKind): kind is 'zsh' | 'bash' | 'fish' {
  return kind === 'zsh' || kind === 'bash' || kind === 'fish'
}

// ── Wrapper scripts ─────────────────────────────────────────────────────────
// Leading spaces keep every line out of interactive history.

/**
 * Whether the settings file $1 of a jj repository holds only what jj writes there itself, run as
 * `sh -c` by all three shells. jj before 0.38 saves the remote's main branch there when it makes a
 * repository; later versions move the file into the person's settings and leave a link, which counts
 * only when it names that place. Neither script holds a single quote.
 */
const JJ_OWN_FILE = sh`LC_ALL=C; export LC_ALL
if [ -L "$1" ]; then
 case "\${XDG_CONFIG_HOME:-}" in /*) c="$XDG_CONFIG_HOME" ;; *) c="$HOME/.config" ;; esac
 t="$(readlink "$1")"; i="\${t#"$c/jj/repos/"}"; [ "$i" != "$t" ] || exit 1
 t="$i"; i="\${t%/config.toml}"; [ "$i" != "$t" ] || exit 1
 case "$i" in *[!0-9a-f]*) exit 1 ;; esac
 [ "\${#i}" -eq 20 ] || exit 1
fi
[ -f "$1" ] && head -c 1024 "$1" | awk "$2"`
/** Exactly the lines jj writes, in full: a file as long as the part that was read is refused. */
const JJ_OWN_LINES = sh`{ size += length($0) + 1 }
NR == 1 && ($0 == "#:schema https://docs.jj-vcs.dev/latest/config-schema.json" || $0 == "#:schema https://jj-vcs.github.io/jj/latest/config-schema.json") { schema = 1; next }
NR == 2 && schema && $0 == "" { next }
NR == 1 + 2 * schema && $0 == "[revset-aliases]" { table = 1; next }
NR == 2 + 2 * schema && table && $0 ~ "^\"trunk[(][)]\" = \"[A-Za-z0-9._/-]+@[A-Za-z0-9._/-]+\"$" { trunk = 1; next }
{ other = 1; exit }
END { exit !(trunk && !other && size < 1024) }`

const ZSH_HOOKS = sh`
 # Read without the person's aliases: a global one (alias -g G='| grep') would change these lines.
 [[ -o aliases ]] && _adea_aliases=1
 builtin unsetopt aliases
 _adea_init() {
 emulate -L zsh
 _adea_key="$(<"$ADEA_SHELL_KEY_FILE")" 2>/dev/null
 typeset -g _adea_helpers="$ADEA_SHELL_HELPERS" _adea_cache="$ADEA_SHELL_CACHE"
 builtin unset ADEA_SHELL_KEY_FILE ADEA_SHELL_HELPERS ADEA_SHELL_CACHE
 if [[ -n "$_adea_key" ]]; then
  typeset -gi _adea_n=0 _adea_running=0
  typeset -g _adea_node_path='' _adea_top_pwd='' _adea_top=''
  zmodload -F zsh/datetime p:EPOCHSECONDS 2>/dev/null
  typeset -g _adea_mode="$ADEA_PROMPT_MODE"
  _adea_emit() { (( ++_adea_n )); builtin printf '\e]6973;%s;%d;%s;%s\a' "$_adea_key" $_adea_n "$1" "\${\${2[1,2000]}//[[:cntrl:]]/ }"; }
  _adea_branch() { command git symbolic-ref --short -q HEAD 2>/dev/null || command git rev-parse --short -q HEAD 2>/dev/null; }
  _adea_node() {
   [[ "$PATH" == "$_adea_node_path" ]] && return
   _adea_node_path="$PATH"
   if (( $+commands[node] )); then _adea_emit N "$(command node --version 2>/dev/null)"; else _adea_emit N ""; fi
  }
  # jj reads settings stored inside a repository and has no option to ignore them, so it runs only
  # where there are none but the ones jj wrote itself; otherwise the chip says "jj". .jj/repo is a
  # folder or, in a second workspace, a file holding the path of one. jj starts in the folder that
  # was checked.
  _adea_jj() {
   local repo="$1/.jj/repo" to="" file
   if [[ -f "$repo" ]]; then
    { IFS= read -r to < "$repo"; } 2>/dev/null && to=""
    case "$to" in '') repo="" ;; /*) repo="$to" ;; *) repo="$1/.jj/$to" ;; esac
   fi
   file="$1/.jj/workspace-config.toml"
   if [[ ! -d "$repo" || -e "$file" || -L "$file" ]]; then builtin printf jj; return 0; fi
   file="$repo/config.toml"
   if [[ -e "$file" || -L "$file" ]] && ! command sh -c '${JJ_OWN_FILE}' sh "$file" '${JJ_OWN_LINES}' 2>/dev/null; then builtin printf jj; return 0; fi
   ( builtin cd -qP -- "$1" >/dev/null 2>&1 && command jj log -r @ --no-graph --ignore-working-copy --color=never -T 'separate(" ", bookmarks, change_id.shortest(8))' 2>/dev/null )
  }
  # Prompt context for the toolbar chips (X events), each sent only when it changes.
  _adea_x() { local v="_adea_x_$1"; [[ "\${(P)v-}" == "$2" ]] && return; typeset -g "$v"="$2"; _adea_emit X "$1=$2"; }
  _adea_context() {
   local b="$1" kc="\${KUBECONFIG%%:*}" d="$PWD" vcs="" line ab="" st="" t="" url="" num="" f="" now
   integer n=0
   _adea_x conda "$CONDA_DEFAULT_ENV"
   _adea_x venv "\${VIRTUAL_ENV:t}"
   _adea_x ssh "\${SSH_CONNECTION:+1}"
   _adea_x user "$USER"
   _adea_x host "\${HOST%%.*}"
   [[ -z "$kc" ]] && kc="$HOME/.kube/config"
   if [[ -r "$kc" ]]; then _adea_x k8s "$(command sed -n 's/^current-context:[[:space:]]*//p' "$kc" 2>/dev/null | command head -n 1)"; else _adea_x k8s ""; fi
   while [[ -n "$d" ]]; do
    if [[ -d "$d/.jj" ]]; then vcs="jj:$(_adea_jj "$d")"; break
    elif [[ -e "$d/.git" ]]; then break
    elif [[ -d "$d/.hg" ]]; then line=default; [[ -r "$d/.hg/branch" ]] && line="$(<"$d/.hg/branch")"; vcs="hg:$line"; break
    elif [[ -d "$d/.svn" ]]; then vcs="svn:$(command svn info --show-item relative-url 2>/dev/null)"; break
    fi
    d="\${d%/*}"
   done
   _adea_x vcs "$vcs"
   if [[ -z "$b" ]]; then _adea_x gitstatus ""; _adea_x gitdiff ""; _adea_x pr ""; return; fi
   st="$(GIT_OPTIONAL_LOCKS=0 command git -c safe.bareRepository=explicit status --porcelain=v2 --branch 2>/dev/null)"
   for line in "\${(@f)st}"; do
    case "$line" in '# branch.ab '*) ab="\${line:12}" ;; '#'*) ;; ?*) n+=1 ;; esac
   done
   _adea_x gitstatus "$ab $n"
   _adea_x gitdiff "$(GIT_OPTIONAL_LOCKS=0 command git -c safe.bareRepository=explicit diff --shortstat HEAD 2>/dev/null)"
   [[ -n "$_adea_cache" ]] || return
   if [[ "$PWD" != "$_adea_top_pwd" ]]; then _adea_top_pwd="$PWD"; _adea_top="$(command git -c safe.bareRepository=explicit rev-parse --show-toplevel 2>/dev/null)"; fi
   if [[ -z "$_adea_top" ]]; then _adea_x pr ""; return; fi
   f="\${_adea_top//\//%}@\${b//\//%}"
   # A long path and branch together would pass the 255 bytes a file name can have.
   (( \${#f} > 200 )) && f="\${f[-200,-1]}"
   f="$_adea_cache/$f"
   now="\${EPOCHSECONDS:-$(command date +%s)}"
   [[ -r "$f" ]] && { IFS= read -r t; IFS= read -r url; IFS= read -r num; } < "$f"
   _adea_x pr "\${num:+$url|$num}"
   [[ "$t" == <-> ]] || t=0
   if (( now - t > 120 )); then
    builtin printf '%s\n%s\n%s\n' "$now" "$url" "$num" >| "$f"
    ( command sh "$_adea_helpers/pr.sh" "$_adea_top" "$b" "$f" >/dev/null 2>&1 & )
   fi
  }
  _adea_precmd() {
   local s=$? b
   # The person's options (set -e, set -u, ksh_arrays, warn_create_global) are not the hooks'.
   emulate -L zsh +x
   if (( _adea_running )); then
    builtin printf '${RESET_LEFT_ON}'
    _adea_emit D $s; _adea_running=0
    # ADEA view: one blank row after the output, the space between two command blocks.
    [[ "$_adea_mode" == adea ]] && builtin printf '\n'
   fi
   _adea_emit P "$PWD"
   b="$(_adea_branch)"
   _adea_emit G "$b"
   _adea_node
   _adea_context "$b"
   _adea_emit A ""
  }
  _adea_preexec() { emulate -L zsh +x; _adea_running=1; _adea_emit C "$1"; }
  # powerlevel10k keeps its hook last and draws its prompt again; ADEA draws the prompt here.
  _adea_has_p10k() { emulate -L zsh; (( \${precmd_functions[(I)_p9k_*]} && $+functions[powerlevel10k_plugin_unload] )); }
  _adea_no_p10k() {
   _adea_has_p10k || return 0
   if (( \${+__p9k_instant_prompt_active} )); then p10k clear-instant-prompt; builtin setopt prompt_cr prompt_sp; fi
   powerlevel10k_plugin_unload
  }
  _adea_blank_prompt() { _adea_no_p10k; PS1=''; RPS1=''; RPROMPT=''; }
  typeset -ga precmd_functions preexec_functions
  precmd_functions=(_adea_precmd \${precmd_functions:#_adea_precmd})
  preexec_functions+=(_adea_preexec)
  if [[ "$ADEA_PROMPT_MODE" == adea ]]; then precmd_functions+=(_adea_blank_prompt); fi
  _adea_emit S "zsh;$ADEA_PROMPT_MODE"
 fi
 }
 _adea_init
 builtin unfunction _adea_init
 [[ "\${ADEA_PROMPT_MODE-}" == adea && -n "\${_adea_key-}" ]] && _adea_no_p10k
 builtin unset ADEA_PROMPT_MODE
 [[ -n "\${_adea_aliases-}" ]] && builtin setopt aliases
 builtin unset _adea_aliases
`

/** zsh reads $ZDOTDIR/.zshenv, .zprofile, .zshrc, .zlogin; each one hands over to the person's own. */
function zshFile(name: '.zshenv' | '.zprofile' | '.zshrc' | '.zlogin'): string {
  const own = sh`
 _adea_dir="$ZDOTDIR"
 ZDOTDIR="\${ADEA_USER_ZDOTDIR:-$HOME}"
 # macOS's /etc/zshrc has just put the history file in ZDOTDIR, which was the wrapper's folder.
 [[ "\${HISTFILE-}" == "$_adea_dir"/* ]] && HISTFILE="$ZDOTDIR/\${HISTFILE##*/}"
 [[ -r "$ZDOTDIR/${name}" ]] && builtin source "$ZDOTDIR/${name}"
 ADEA_USER_ZDOTDIR="$ZDOTDIR"
`
  const restore = sh`
 if [[ -n "\${ADEA_ZDOTDIR_WAS_SET-}" || "$ADEA_USER_ZDOTDIR" != "$HOME" ]]; then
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
  [[ "$ADEA_SHELL_BANNER_NOWRAP" == 1 ]] && builtin printf '\e[?7l'
  [[ -r /etc/profile ]] && builtin source /etc/profile
  if [[ -r "$HOME/.bash_profile" ]]; then builtin source "$HOME/.bash_profile"
  elif [[ -r "$HOME/.bash_login" ]]; then builtin source "$HOME/.bash_login"
  elif [[ -r "$HOME/.profile" ]]; then builtin source "$HOME/.profile"
  fi
  [[ "\${ADEA_SHELL_BANNER_NOWRAP-}" == 1 ]] && builtin printf '\e[?7h'
 else
  [[ -r "$HOME/.bashrc" ]] && builtin source "$HOME/.bashrc"
 fi
 # Startup files may leave set -e, -u or -x on; the wrapper runs without them and puts them back.
 _adea_flags=$-; builtin set +eux
 builtin unset ADEA_SHELL_LOGIN ADEA_SHELL_BANNER_NOWRAP
 # A sandbox's guest image sets up no colour for ls and grep: a desktop's own bashrc does.
 if [[ "$ADEA_SHELL_COLORS" == 1 ]]; then
  if [[ -z "\${LS_COLORS-}" ]] && builtin type -P dircolors >/dev/null 2>&1; then builtin eval "$(command dircolors -b 2>/dev/null)"; fi
  if ! builtin alias ls >/dev/null 2>&1 && command ls --color=auto -d / >/dev/null 2>&1; then builtin alias ls='ls --color=auto'; fi
  if ! builtin alias grep >/dev/null 2>&1 && builtin printf 'x\n' | command grep --color=auto -q x 2>/dev/null; then builtin alias grep='grep --color=auto'; fi
  # The image's plain prompt in the terminal theme's own colours (ANSI green and blue), and
  # colour from tools that only use it when asked (Andrew, Dec 13: "plain white text").
  if [[ "$PS1" != *'\['* && "$PS1" != *$'\e'* ]]; then PS1='\[\e[32m\]\u\[\e[0m\] \[\e[34m\]\w\[\e[0m\] \$ '; fi
  builtin export CLICOLOR=1 LESS="\${LESS:--R}"
 fi
 builtin unset ADEA_SHELL_COLORS
 _adea_key="$(< "$ADEA_SHELL_KEY_FILE")" 2>/dev/null
 _adea_helpers="$ADEA_SHELL_HELPERS"; _adea_cache="$ADEA_SHELL_CACHE"
 builtin unset ADEA_SHELL_KEY_FILE ADEA_SHELL_HELPERS ADEA_SHELL_CACHE
 if [[ -n "$_adea_key" ]]; then
  _adea_n=0; _adea_running=0; _adea_ready=0; _adea_mode="$ADEA_PROMPT_MODE"
  # _adea_seen: the history number at the last prompt. _adea_entered: PS0 saw a command being run.
  # _adea_void: always empty.
  _adea_seen=''; _adea_num=''; _adea_text=''; _adea_entered=0; _adea_ps0_on=0; _adea_void=''
  _adea_node_path=''; _adea_top_pwd=''; _adea_top=''
  _adea_emit() { _adea_n=$((_adea_n + 1)); local p="\${2:0:2000}"; p="\${p//[[:cntrl:]]/ }"; builtin printf '\e]6973;%s;%d;%s;%s\a' "$_adea_key" "$_adea_n" "$1" "$p"; }
  _adea_branch() { command git symbolic-ref --short -q HEAD 2>/dev/null || command git rev-parse --short -q HEAD 2>/dev/null; }
  # The person's set -e, -u and -x are off while a hook runs. Its error output goes nowhere.
  _adea_restore() { case "$1" in *e*) builtin set -e ;; esac; case "$1" in *u*) builtin set -u ;; esac; case "$1" in *x*) builtin set -x ;; esac; }
  # Output with no final newline leaves the cursor in its row. As many spaces as columns reach the
  # next row only from there, so a block always ends below its output (zsh does this itself). A
  # COLUMNS from before a resize would clear that output instead: a subshell under checkwinsize
  # makes bash read the size again.
  _adea_fresh_row() {
   if ! builtin shopt -q checkwinsize; then builtin shopt -s checkwinsize; ( : ); builtin shopt -u checkwinsize; fi
   [[ "\${COLUMNS:-0}" -gt 0 ]] && builtin printf '\e[0m%*s\r\e[K' "$COLUMNS" ''
  }
  _adea_precmd() {
   local s=$? flags=$- b
   builtin set +eux
   # bash before 4.4 has no PS0, and its DEBUG trap misses ( subshells ) and function definitions:
   # their exit code is still told here.
   if [[ $_adea_ready == 1 && $_adea_ps0_on == 0 ]]; then
    _adea_last
    if [[ "$_adea_num" != "$_adea_seen" ]]; then _adea_emit C "$_adea_text"; _adea_running=1; fi
   fi
   _adea_ready=0
   if [[ $_adea_running == 1 ]]; then
    builtin printf '${RESET_LEFT_ON}'
    [[ "$_adea_mode" == adea ]] && _adea_fresh_row
    _adea_emit D "$s"; _adea_running=0
    [[ "$_adea_mode" == adea ]] && builtin printf '\n'
   fi
   _adea_hook
   _adea_emit P "$PWD"
   b="$(_adea_branch)"
   _adea_emit G "$b"
   _adea_node
   _adea_context "$b"
   _adea_restore "$flags"
   # A failing status would end a shell that has set -e.
   case "$flags" in *e*) return 0 ;; esac
   return $s
  } 2>/dev/null
  # jj reads settings stored inside a repository and has no option to ignore them, so it runs only
  # where there are none but the ones jj wrote itself; otherwise the chip says "jj". .jj/repo is a
  # folder or, in a second workspace, a file holding the path of one. jj starts in the folder that
  # was checked.
  _adea_jj() {
   local repo="$1/.jj/repo" to="" file
   if [[ -f "$repo" ]]; then
    { IFS= read -r to < "$repo"; } 2>/dev/null && to=""
    case "$to" in '') repo="" ;; /*) repo="$to" ;; *) repo="$1/.jj/$to" ;; esac
   fi
   file="$1/.jj/workspace-config.toml"
   if [[ ! -d "$repo" || -e "$file" || -L "$file" ]]; then builtin printf jj; return 0; fi
   file="$repo/config.toml"
   if [[ -e "$file" || -L "$file" ]] && ! command sh -c '${JJ_OWN_FILE}' sh "$file" '${JJ_OWN_LINES}' 2>/dev/null; then builtin printf jj; return 0; fi
   ( builtin cd -P -- "$1" >/dev/null 2>&1 && command jj log -r @ --no-graph --ignore-working-copy --color=never -T 'separate(" ", bookmarks, change_id.shortest(8))' 2>/dev/null )
  }
  # Prompt context for the toolbar chips (X events), each sent only when it changes.
  _adea_x() { local v="_adea_x_$1"; [[ "\${!v-}" == "$2" ]] && return 0; builtin printf -v "$v" '%s' "$2"; _adea_emit X "$1=$2"; }
  _adea_context() {
   local b="$1" kc="\${KUBECONFIG%%:*}" d="$PWD" vcs="" line ab="" st="" t="" url="" num="" f="" now n=0
   _adea_x conda "$CONDA_DEFAULT_ENV"
   _adea_x venv "\${VIRTUAL_ENV##*/}"
   _adea_x ssh "\${SSH_CONNECTION:+1}"
   _adea_x user "$USER"
   _adea_x host "\${HOSTNAME%%.*}"
   [[ -z "$kc" ]] && kc="$HOME/.kube/config"
   if [[ -r "$kc" ]]; then _adea_x k8s "$(command sed -n 's/^current-context:[[:space:]]*//p' "$kc" 2>/dev/null | command head -n 1)"; else _adea_x k8s ""; fi
   while [[ -n "$d" ]]; do
    if [[ -d "$d/.jj" ]]; then vcs="jj:$(_adea_jj "$d")"; break
    elif [[ -e "$d/.git" ]]; then break
    elif [[ -d "$d/.hg" ]]; then line=default; [[ -r "$d/.hg/branch" ]] && line="$(< "$d/.hg/branch")"; vcs="hg:$line"; break
    elif [[ -d "$d/.svn" ]]; then vcs="svn:$(command svn info --show-item relative-url 2>/dev/null)"; break
    fi
    d="\${d%/*}"
   done
   _adea_x vcs "$vcs"
   if [[ -z "$b" ]]; then _adea_x gitstatus ""; _adea_x gitdiff ""; _adea_x pr ""; return 0; fi
   st="$(GIT_OPTIONAL_LOCKS=0 command git -c safe.bareRepository=explicit status --porcelain=v2 --branch 2>/dev/null)"
   while IFS= read -r line; do
    case "$line" in '# branch.ab '*) ab="\${line:12}" ;; '#'*) ;; ?*) n=$((n + 1)) ;; esac
   done <<< "$st"
   _adea_x gitstatus "$ab $n"
   _adea_x gitdiff "$(GIT_OPTIONAL_LOCKS=0 command git -c safe.bareRepository=explicit diff --shortstat HEAD 2>/dev/null)"
   [[ -n "$_adea_cache" ]] || return 0
   if [[ "$PWD" != "$_adea_top_pwd" ]]; then _adea_top_pwd="$PWD"; _adea_top="$(command git -c safe.bareRepository=explicit rev-parse --show-toplevel 2>/dev/null)"; fi
   if [[ -z "$_adea_top" ]]; then _adea_x pr ""; return 0; fi
   f="\${_adea_top//\//%}@\${b//\//%}"
   # A long path and branch together would pass the 255 bytes a file name can have.
   [[ \${#f} -gt 200 ]] && f="\${f:\${#f}-200}"
   f="$_adea_cache/$f"
   now="\${EPOCHSECONDS:-$(command date +%s)}"
   [[ -r "$f" ]] && { IFS= read -r t; IFS= read -r url; IFS= read -r num; } < "$f"
   _adea_x pr "\${num:+$url|$num}"
   [[ "$t" =~ ^[0-9]+$ ]] || t=0
   if (( now - t > 120 )); then
    builtin printf '%s\n%s\n%s\n' "$now" "$url" "$num" >| "$f"
    ( command sh "$_adea_helpers/pr.sh" "$_adea_top" "$b" "$f" >/dev/null 2>&1 & )
   fi
   return 0
  }
  _adea_node() {
   [[ "$PATH" == "$_adea_node_path" ]] && return
   _adea_node_path="$PATH"
   if builtin type -P node >/dev/null 2>&1; then _adea_emit N "$(command node --version 2>/dev/null)"; else _adea_emit N ""; fi
  }
  _adea_prompt_ready() {
   if [[ "$_adea_mode" == adea ]]; then PS1=''; fi
   _adea_last
   _adea_seen="$_adea_num"; _adea_entered=0
   case "\${PS0-}" in *_adea_ps0*) _adea_ps0_on=1 ;; *) _adea_ps0_on=0 ;; esac
   _adea_emit A ""
   _adea_ready=1
  } 2>/dev/null
  # The newest history entry: its number and its text.
  _adea_last() {
   local h
   h="$(HISTTIMEFORMAT= builtin history 1)"
   h="\${h#"\${h%%[![:space:]]*}"}"
   _adea_num="\${h%%[!0-9]*}"
   h="\${h#*[[:space:]]}"
   _adea_text="\${h#"\${h%%[![:space:]]*}"}"
  }
  # Whether PS0 told the command: it is new in the history. One HISTCONTROL or HISTIGNORE kept out
  # is told by the DEBUG trap, but for a repeated ( subshell ), which that trap never sees.
  _adea_told() { [[ -n "$_adea_num" ]] && [[ "$_adea_num" != "$_adea_seen" || "$_adea_text" == '('* ]]; }
  _adea_ps0() { builtin set +eux; _adea_last; if _adea_told; then _adea_emit C "$_adea_text"; fi; } 2>/dev/null
  _adea_preexec() {
   local flags=$- command="$BASH_COMMAND"
   builtin set +eux
   if [[ $_adea_ps0_on == 1 ]]; then
    # Only a command line starts a command: a key binding, or a program another tool added after
    # the prompt hook, reaches this trap without PS0.
    if [[ $_adea_entered == 1 ]]; then
     _adea_entered=0; _adea_ready=0
     _adea_last
     _adea_told || _adea_emit C "$(_adea_commandline "$command")"
    fi
   elif [[ $_adea_ready == 1 && -z "\${COMP_LINE-}" && -z "\${READLINE_LINE+x}" ]]; then
    _adea_ready=0; _adea_running=1
    _adea_last
    _adea_emit C "$(_adea_commandline "$command")"
   fi
   _adea_restore "$flags"
   return 0
  } 2>/dev/null
  # The line as typed; the command itself when the line was kept out of the history.
  _adea_commandline() {
   if [[ -n "$_adea_num" ]] && [[ "$_adea_num" != "$_adea_seen" || "$_adea_text" == *"$1"* ]]; then builtin printf '%s' "$_adea_text"
   else builtin printf '%s' "$1"; fi
  }
  # The person's part of a PROMPT_COMMAND value. A tool may have added right behind a hook ("; x").
  _adea_own() {
   local nl=$'\n' c="$1"
   c="\${c//_adea_precmd$nl/}"
   c="\${c%"\${nl}_adea_prompt_ready"}"
   _adea_text="\${c//_adea_prompt_ready/:}"
  }
  # Puts the two hooks first and last in PROMPT_COMMAND, again after a tool added to it or a
  # reloaded startup file replaced it. Joined by line breaks: the person's own may end in ";".
  _adea_hook() {
   local nl=$'\n' c joined='' kind
   local -a list
   kind="$(builtin declare -p PROMPT_COMMAND 2>/dev/null)"
   # A child bash has no hooks to call.
   builtin export -n PROMPT_COMMAND
   if [[ "$kind" == "declare -a"* && ( \${BASH_VERSINFO[0]} -gt 5 || ( \${BASH_VERSINFO[0]} == 5 && \${BASH_VERSINFO[1]} -ge 1 ) ) ]]; then
    [[ "\${PROMPT_COMMAND[0]-}" == _adea_precmd && "\${PROMPT_COMMAND[\${#PROMPT_COMMAND[@]}-1]-}" == _adea_prompt_ready ]] && return 0
    list=()
    for c in "\${PROMPT_COMMAND[@]}"; do
     _adea_own "$c"; c="$_adea_text"
     [[ -z "$c" || "$c" == _adea_precmd || "$c" == : ]] || list[\${#list[@]}]="$c"
    done
    PROMPT_COMMAND=(_adea_precmd "\${list[@]}" _adea_prompt_ready)
    return 0
   fi
   c="\${PROMPT_COMMAND-}"
   [[ "$c" == _adea_precmd$nl* && "$c" == *\${nl}_adea_prompt_ready ]] && return 0
   _adea_own "$c"; c="$_adea_text"
   joined="_adea_precmd$nl"
   [[ -n "$c" ]] && joined="$joined$c$nl"
   PROMPT_COMMAND="\${joined}_adea_prompt_ready"
   return 0
  }
  if [[ -n "$(builtin declare -F __bp_preexec_invoke_exec)" ]]; then
   # bash-preexec is already loaded: join its hook lists instead of taking the DEBUG trap.
   _adea_hook() { :; }
   _adea_bp_precmd() { _adea_precmd; _adea_prompt_ready; }
   _adea_bp_preexec() { _adea_ready=0; _adea_last; if [[ $_adea_ps0_on == 1 ]] && _adea_told; then return 0; fi; _adea_running=1; _adea_emit C "$1"; }
   precmd_functions=(_adea_bp_precmd "\${precmd_functions[@]}")
   preexec_functions+=(_adea_bp_preexec)
  else
   _adea_previous_debug="$(builtin trap -p DEBUG)"
   if [[ -n "$_adea_previous_debug" ]]; then
    _adea_previous_debug="\${_adea_previous_debug#trap -- }"
    _adea_previous_debug="\${_adea_previous_debug% DEBUG}"
    builtin eval "_adea_previous_debug=$_adea_previous_debug"
    # With set -o posix, a trap nobody set reads "-".
    [[ "$_adea_previous_debug" == - ]] && _adea_previous_debug=''
   fi
   # Runs before every command. $_ is passed last, so it is still $_ to the command itself.
   _adea_debug() {
    case "$BASH_COMMAND" in
     _adea_*) ;;
     *)
      # A reloaded startup file that replaced PROMPT_COMMAND: its first command runs at the prompt.
      if [[ $_adea_running == 1 && $_adea_entered == 0 && "\${PROMPT_COMMAND-}" != _adea_* && "\${PROMPT_COMMAND-}" == "$BASH_COMMAND"* ]]; then
       _adea_status "$1"; _adea_precmd; _adea_prompt_ready
      # The other commands of a running line (a long loop) stop here.
      elif [[ $_adea_entered == 1 || $_adea_ready == 1 ]]; then _adea_preexec
      fi
      if [[ -n "$_adea_previous_debug" ]]; then builtin eval ': "\${2-}"; '"$_adea_previous_debug"; fi ;;
    esac
   }
   _adea_status() { return "\${1:-0}"; }
   builtin trap '_adea_debug "$?" "$_"' DEBUG
   _adea_hook
  fi
  # bash 4.4 and later expands PS0 once for each command line it runs, before it starts, ( subshells ) too.
  if [[ \${BASH_VERSINFO[0]} -lt 4 || ( \${BASH_VERSINFO[0]} == 4 && \${BASH_VERSINFO[1]} -lt 4 ) ]]; then
   # The bash that comes with macOS knows no bracketed paste, which ADEA sends several lines in:
   # it would read the marks as text.
   builtin bind '"\e[200~": ""' 2>/dev/null
   builtin bind '"\e[201~": ""' 2>/dev/null
  elif builtin shopt -q promptvars; then
   PS0="\${PS0-}"'$(_adea_ps0)\${_adea_void:$((_adea_n+=1,_adea_entered=1,_adea_running=1)):0}'
  fi
  _adea_emit S "bash;$_adea_mode"
 fi
 builtin unset ADEA_PROMPT_MODE
 case "$_adea_flags" in *u*) builtin set -u ;; esac
 case "$_adea_flags" in *x*) builtin set -x ;; esac
 case "$_adea_flags" in *e*) builtin set -e ;; esac
`

const FISH_INIT = sh`# Adea shell integration. Your own config has already loaded unchanged.
if test -r "$ADEA_SHELL_KEY_FILE"
    read -g __adea_key < "$ADEA_SHELL_KEY_FILE"
end
set -g __adea_helpers "$ADEA_SHELL_HELPERS"
set -g __adea_cache "$ADEA_SHELL_CACHE"
set -e ADEA_SHELL_KEY_FILE ADEA_SHELL_HELPERS ADEA_SHELL_CACHE
if test -n "$__adea_key"
    set -g __adea_n 0
    set -g __adea_running 0
    set -g __adea_mode "$ADEA_PROMPT_MODE"
    function __adea_emit
        set -g __adea_n (math $__adea_n + 1)
        set -l payload (string replace -ra '[[:cntrl:]]' ' ' -- (string sub -l 2000 -- "$argv[2]" | string collect) | string collect)
        printf '\e]6973;%s;%d;%s;%s\a' $__adea_key $__adea_n $argv[1] "$payload"
    end
    function __adea_postexec --on-event fish_postexec
        set -l s $status
        set -g __adea_running 0
        printf '${RESET_LEFT_ON}'
        # A block ends on a fresh row, as in the bash wrapper.
        if test "$__adea_mode" = adea
            # $COLUMNS is still the old one when the pane was resized while the command ran.
            set -l size (command stty size < /dev/tty 2>/dev/null | string split ' ')
            if test "$size[2]" -gt 0 2>/dev/null
                printf '\e[0m%s\r\e[K' (string repeat -n $size[2] ' ')
            end
        end
        __adea_emit D $s
        if test "$__adea_mode" = adea
            printf '\n'
        end
    end
    function __adea_preexec --on-event fish_preexec
        set -g __adea_running 1
        __adea_emit C "$argv[1]"
    end
    # Prompt context for the toolbar chips (X events), each sent only when it changes.
    function __adea_x
        set -l v __adea_x_$argv[1]
        if set -q $v; and test "$$v" = "$argv[2]"
            return
        end
        # Like zsh and bash, a field that starts out empty is not sent.
        if not set -q $v; and test -z "$argv[2]"
            set -g $v ""
            return
        end
        set -g $v "$argv[2]"
        __adea_emit X "$argv[1]=$argv[2]"
    end
    # As in zsh and bash: jj runs only where the repository stores no settings but jj's own.
    function __adea_jj
        set -l repo "$argv[1]/.jj/repo"
        if test -f "$repo"
            set -l to ""
            test -r "$repo"; and set to (string collect --no-trim-newlines < "$repo")
            if test -z "$to"; or string match -qr '\n' -- "$to"
                set repo ""
            else if string match -q '/*' -- "$to"
                set repo "$to"
            else
                set repo "$argv[1]/.jj/$to"
            end
        end
        set -l file "$argv[1]/.jj/workspace-config.toml"
        if not test -d "$repo"; or test -e "$file"; or test -L "$file"
            echo jj
            return
        end
        set file "$repo/config.toml"
        if test -e "$file"; or test -L "$file"
            if not command sh -c '${JJ_OWN_FILE}' sh "$file" '${JJ_OWN_LINES}' 2>/dev/null
                echo jj
                return
            end
        end
        command sh -c 'cd -P -- "$1" && shift && exec jj "$@"' sh "$argv[1]" log -r @ --no-graph --ignore-working-copy --color=never -T 'separate(" ", bookmarks, change_id.shortest(8))' 2>/dev/null
    end
    function __adea_context
        set -l b "$argv[1]"
        __adea_x conda "$CONDA_DEFAULT_ENV"
        __adea_x venv (string replace -r '.*/' '' -- "$VIRTUAL_ENV")
        set -l ssh ""
        test -n "$SSH_CONNECTION"; and set ssh 1
        __adea_x ssh "$ssh"
        __adea_x user "$USER"
        __adea_x host (prompt_hostname)
        set -l kc (string split -m1 : -- "$KUBECONFIG")[1]
        test -z "$kc"; and set kc "$HOME/.kube/config"
        set -l k8s ""
        if test -r "$kc"
            set k8s (command sed -n 's/^current-context:[[:space:]]*//p' "$kc" 2>/dev/null | command head -n 1)
        end
        __adea_x k8s "$k8s"
        set -l d "$PWD"
        set -l vcs ""
        while test -n "$d"
            if test -d "$d/.jj"
                set -l out (__adea_jj "$d" | string collect)
                set vcs "jj:$out"
                break
            else if test -e "$d/.git"
                break
            else if test -d "$d/.hg"
                set -l hb default
                test -r "$d/.hg/branch"; and read hb < "$d/.hg/branch"
                set vcs "hg:$hb"
                break
            else if test -d "$d/.svn"
                set -l out (command svn info --show-item relative-url 2>/dev/null | string collect)
                set vcs "svn:$out"
                break
            end
            set d (string replace -r '/[^/]*$' '' -- "$d")
        end
        __adea_x vcs "$vcs"
        if test -z "$b"
            __adea_x gitstatus ""
            __adea_x gitdiff ""
            __adea_x pr ""
            return
        end
        set -l st (GIT_OPTIONAL_LOCKS=0 command git -c safe.bareRepository=explicit status --porcelain=v2 --branch 2>/dev/null)
        set -l ab (string replace -rf '^# branch\.ab ' '' -- $st)
        set -l n (string match -v -- '#*' $st | count)
        __adea_x gitstatus "$ab $n"
        __adea_x gitdiff (GIT_OPTIONAL_LOCKS=0 command git -c safe.bareRepository=explicit diff --shortstat HEAD 2>/dev/null | string trim | string collect)
        test -n "$__adea_cache"; or return
        if test "$PWD" != "$__adea_top_pwd"
            set -g __adea_top_pwd "$PWD"
            set -g __adea_top (command git -c safe.bareRepository=explicit rev-parse --show-toplevel 2>/dev/null | string collect)
        end
        if test -z "$__adea_top"
            __adea_x pr ""
            return
        end
        # A long path and branch together would pass the 255 bytes a file name can have.
        set -l f "$__adea_cache/"(string replace -a / % -- "$__adea_top@$b" | string sub -s -200 | string collect)
        set -l now (command date +%s)
        set -l t 0
        set -l url ""
        set -l num ""
        if test -r "$f"
            begin
                read t
                read url
                read num
            end < "$f"
        end
        if test -n "$num"
            __adea_x pr "$url|$num"
        else
            __adea_x pr ""
        end
        string match -qr '^[0-9]+$' -- "$t"; or set t 0
        if test (math $now - $t) -gt 120
            printf '%s\n%s\n%s\n' $now "$url" "$num" > "$f"
            command sh "$__adea_helpers/pr.sh" "$__adea_top" "$b" "$f" >/dev/null 2>&1 &
            disown 2>/dev/null
        end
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
        __adea_context "$branch"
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

/**
 * PowerShell (pwsh 7 and Windows PowerShell 5.1, on Windows and elsewhere). The person's profile
 * has loaded before this runs (-NoExit -Command); the wrapper keeps their prompt function and calls
 * it in shell prompt mode. The command start (C) comes from PSReadLine's history handler, chained
 * to the one already set; without PSReadLine the shell still reports its folder and prompts.
 * On Windows, PSReadLine redraws the line after nearly every character it reads and knows no
 * bracketed paste, so a command sent whole took a few hundred milliseconds and a multi-line one ran
 * line by line. The text between two Ctrl+Alt+Shift+F12 keys goes into its buffer in one step; the
 * S event says "insert" when that key is bound. PSReadLine reads ahead into a private queue that no
 * public call reaches: when it cannot be found the key stays unbound and text is typed as before.
 * Written without backticks or non-ASCII text so it reads the same in every PowerShell.
 */
const PWSH_INIT = sh`# Adea shell integration. Your own profile has already loaded unchanged.
$global:__adea_key = ''
try {
 if ($env:ADEA_SHELL_KEY_FILE) { $global:__adea_key = [IO.File]::ReadAllText($env:ADEA_SHELL_KEY_FILE).Trim() }
} catch { $global:__adea_key = '' }
$global:__adea_mode = [string]$env:ADEA_PROMPT_MODE
foreach ($__adea_name in @('ADEA_SHELL_KEY_FILE', 'ADEA_SHELL_HELPERS', 'ADEA_SHELL_CACHE', 'ADEA_PROMPT_MODE')) {
 Remove-Item -LiteralPath "Env:$__adea_name" -ErrorAction SilentlyContinue
}
Remove-Variable -Name __adea_name -Scope Global -ErrorAction SilentlyContinue
if ($global:__adea_key) {
 $global:__adea_n = 0
 $global:__adea_running = $false
 $global:__adea_node_path = $null
 $global:__adea_native = $null
 $global:__adea_error = $null
 $global:__adea_git_path = $null
 $global:__adea_has_git = $false
 $global:__adea_xs = @{}
 $global:__adea_prev_prompt = $function:prompt
 function global:__adea_emit([string]$Kind, [string]$Payload) {
  $global:__adea_n += 1
  if ($Payload.Length -gt 2000) { $Payload = $Payload.Substring(0, 2000) }
  $clean = $Payload -replace '[\x00-\x1f\x7f]', ' '
  [Console]::Write([string][char]27 + ']6973;' + $global:__adea_key + ';' + $global:__adea_n + ';' + $Kind + ';' + $clean + [string][char]7)
 }
 function global:__adea_branch {
  if ($env:PATH -cne $global:__adea_git_path) {
   $global:__adea_git_path = $env:PATH
   $global:__adea_has_git = [bool](Get-Command git -CommandType Application -ErrorAction SilentlyContinue)
  }
  if (-not $global:__adea_has_git) { return '' }
  $b = ''
  try {
   $b = [string](@(& git symbolic-ref --short -q HEAD 2>$null) | Select-Object -First 1)
   if (-not $b) { $b = [string](@(& git rev-parse --short -q HEAD 2>$null) | Select-Object -First 1) }
  } catch { $b = '' }
  return $b
 }
 function global:__adea_node {
  if ($env:PATH -ceq $global:__adea_node_path) { return }
  $global:__adea_node_path = $env:PATH
  $node = Get-Command node -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
  $version = ''
  if ($node) {
   try { $version = [string](@(& $node.Path --version 2>$null) | Select-Object -First 1) } catch { $version = '' }
  }
  __adea_emit N $version
 }
 # Prompt context for the toolbar chips (X events), each sent only when it changes.
 function global:__adea_x([string]$Field, [string]$Value) {
  $previous = $global:__adea_xs[$Field]
  if ($null -eq $previous) { $previous = '' }
  if ($previous -ceq $Value) { return }
  $global:__adea_xs[$Field] = $Value
  __adea_emit X ($Field + '=' + $Value)
 }
 function global:__adea_context([string]$Branch) {
  __adea_x conda ([string]$env:CONDA_DEFAULT_ENV)
  $venv = ''
  if ($env:VIRTUAL_ENV) { $venv = Split-Path -Leaf $env:VIRTUAL_ENV }
  __adea_x venv $venv
  $ssh = ''
  if ($env:SSH_CONNECTION) { $ssh = '1' }
  __adea_x ssh $ssh
  $account = [string]$env:USERNAME
  if (-not $account) { $account = [string]$env:USER }
  __adea_x user $account
  $machine = [string]$env:COMPUTERNAME
  if (-not $machine) { $machine = [Environment]::MachineName }
  $machine = $machine.Split('.')[0]
  __adea_x host $machine
  if (-not $Branch) {
   __adea_x gitstatus ''
   __adea_x gitdiff ''
   return
  }
  $locks = $env:GIT_OPTIONAL_LOCKS
  $env:GIT_OPTIONAL_LOCKS = '0'
  try {
   $ab = ''
   $n = 0
   foreach ($line in @(& git -c safe.bareRepository=explicit status --porcelain=v2 --branch 2>$null)) {
    $text = [string]$line
    if ($text.StartsWith('# branch.ab ')) { $ab = $text.Substring(12) }
    elseif ($text.StartsWith('#')) { }
    elseif ($text) { $n += 1 }
   }
   __adea_x gitstatus ($ab + ' ' + $n)
   $diff = (@(& git -c safe.bareRepository=explicit diff --shortstat HEAD 2>$null) -join ' ').Trim()
   __adea_x gitdiff $diff
  } catch { } finally { $env:GIT_OPTIONAL_LOCKS = $locks }
 }
 function global:__adea_preexec([string]$Line) {
  $global:__adea_running = $true
  $global:__adea_native = $null
  if (Test-Path -LiteralPath Variable:global:LASTEXITCODE) { $global:__adea_native = $global:LASTEXITCODE }
  $global:__adea_error = $global:Error | Select-Object -First 1
  __adea_emit C $Line
 }
 function global:prompt {
  $ok = $?
  # Unset until a program has run, which Set-StrictMode makes an error to read.
  $native = $null
  if (Test-Path -LiteralPath Variable:global:LASTEXITCODE) { $native = $global:LASTEXITCODE }
  if ($global:__adea_running) {
   $global:__adea_running = $false
   $code = 0
   if (-not $ok) {
    $code = 1
    # A failed cmdlet leaves the exit code of the last program that ran, so that one is not used.
    $failure = $global:Error | Select-Object -First 1
    $cmdlet = $native -eq $global:__adea_native -and $failure -and -not [object]::ReferenceEquals($failure, $global:__adea_error)
    if (-not $cmdlet -and $native -is [int] -and $native -gt 0 -and $native -le 255) { $code = $native }
   }
   [Console]::Write((@(${LEFT_ON.map((sequence) => `'${sequence}'`).join(', ')}) | ForEach-Object { [string][char]27 + $_ }) -join '')
   # A block ends on a fresh row, as in the bash wrapper.
   if ($global:__adea_mode -eq 'adea') {
    $esc = [string][char]27
    # Without a console there is no width to read.
    try { [Console]::Write($esc + '[0m' + (' ' * [Console]::WindowWidth) + [char]13 + $esc + '[K') } catch { }
   }
   __adea_emit D ([string]$code)
   # ADEA view: one blank row after the output, the space between two command blocks.
   if ($global:__adea_mode -eq 'adea') { [Console]::Write([string][char]10) }
  }
  $location = $ExecutionContext.SessionState.Path.CurrentLocation
  if ($location.Provider.Name -eq 'FileSystem') { __adea_emit P $location.ProviderPath }
  $branch = __adea_branch
  __adea_emit G $branch
  __adea_node
  __adea_context $branch
  __adea_emit A ''
  $global:LASTEXITCODE = $native
  # An empty prompt would show PS>; a colour reset draws nothing.
  if ($global:__adea_mode -eq 'adea') { return ([string][char]27 + '[0m') }
  if ($global:__adea_prev_prompt) {
   # Their prompt reads $? for the last command (starship, oh-my-posh); this sets it to false.
   if (-not $ok) { Write-Error '' -ErrorAction Ignore }
   return (& $global:__adea_prev_prompt)
  }
  return ('PS ' + $location.Path + '> ')
 }
 try {
  if (Get-Command Set-PSReadLineOption -ErrorAction SilentlyContinue) {
   $global:__adea_prev_history = (Get-PSReadLineOption).AddToHistoryHandler
   Set-PSReadLineOption -AddToHistoryHandler {
    param([string]$line)
    __adea_preexec $line
    if ($global:__adea_prev_history) { return $global:__adea_prev_history.Invoke($line) }
    return $true
   }
  }
 } catch { }
 $global:__adea_insert = ''
 if ($env:OS -eq 'Windows_NT') {
  try {
   $__adea_flags = [Reflection.BindingFlags]'NonPublic,Static,Instance'
   $__adea_type = [Microsoft.PowerShell.PSConsoleReadLine]
   $__adea_line = $__adea_type.GetField('_singleton', $__adea_flags).GetValue($null)
   $global:__adea_keys = $__adea_type.GetField('_queuedKeys', $__adea_flags).GetValue($__adea_line)
   if ($null -ne $global:__adea_keys) {
    Set-PSReadLineKeyHandler -Chord 'Ctrl+Alt+Shift+F12' -BriefDescription 'AdeaInsert' -Description 'Inserts the text ADEA sends up to the next such key' -ScriptBlock {
     param($key, $arg)
     $text = New-Object System.Text.StringBuilder
     $quiet = [Diagnostics.Stopwatch]::StartNew()
     while ($quiet.ElapsedMilliseconds -lt 2000) {
      if ($global:__adea_keys.Count -gt 0) { $next = $global:__adea_keys.Dequeue() }
      elseif ([Console]::KeyAvailable) { $next = [Console]::ReadKey($true) }
      else { [Threading.Thread]::Sleep(0); continue }
      $code = [int]$next.KeyChar
      if ($code -eq 0) { break }
      if ($code -eq 13) { $code = 10 }
      [void]$text.Append([char]$code)
      $quiet.Restart()
     }
     if ($text.Length -gt 0) { [Microsoft.PowerShell.PSConsoleReadLine]::Insert($text.ToString()) }
    }
    $global:__adea_insert = ';insert'
   }
  } catch { }
  Remove-Variable -Name __adea_flags, __adea_type, __adea_line -ErrorAction SilentlyContinue
 }
 $global:__adea_shell = 'pwsh'
 if ($PSVersionTable.PSEdition -ne 'Core') { $global:__adea_shell = 'powershell' }
 __adea_emit S ($global:__adea_shell + ';' + $global:__adea_mode + $global:__adea_insert)
 Remove-Variable -Name __adea_shell, __adea_insert -Scope Global -ErrorAction SilentlyContinue
}
`

/** The -Command that loads the wrapper: a script block, so no execution policy is changed. */
export function pwshLoader(scriptPath: string): string {
  return `. ([ScriptBlock]::Create([IO.File]::ReadAllText('${scriptPath.replaceAll("'", "''")}')))`
}

/** The --init-command that loads the wrapper; the data folder can hold a space ("Application Support"). */
function fishLoader(scriptPath: string): string {
  return `source '${scriptPath.replace(/[\\']/g, '\\$&')}'`
}

/**
 * Looks up the open pull request (GitHub, gh) or merge request (GitLab, glab) for a branch, in the
 * background so a prompt never waits on the network. Writes "<time>\n<remote>\n<number>" for the
 * wrapper to read at its next prompt; nothing when the CLI is missing or not signed in.
 */
const PR_LOOKUP = sh`# Adea shell integration: the pull or merge request for a branch.
root="$1"; branch="$2"; out="$3"
url="$(command git -C "$root" remote get-url origin 2>/dev/null)"
number=""
case "$url" in
 *github.com[:/]*)
  if command -v gh >/dev/null 2>&1; then
   number="$(cd "$root" && GH_PROMPT_DISABLED=1 command gh pr view --json number,state --jq 'select(.state == "OPEN") | .number' -- "$branch" 2>/dev/null)"
  fi ;;
 *gitlab*)
  if command -v glab >/dev/null 2>&1; then
   number="$(cd "$root" && command glab mr list --source-branch "$branch" --output json 2>/dev/null | command grep -o '"iid": *[0-9]*' | command head -n 1 | command sed 's/[^0-9]//g')"
  fi ;;
esac
case "$number" in *[!0-9]*) number="" ;; esac
command printf '%s\n%s\n%s\n' "$(command date +%s)" "$url" "$number" > "$out.$$" && command mv -f "$out.$$" "$out"
`

const FILES: ReadonlyArray<readonly [string, string]> = [
  ['zsh/.zshenv', zshFile('.zshenv')],
  ['zsh/.zprofile', zshFile('.zprofile')],
  ['zsh/.zshrc', zshFile('.zshrc')],
  ['zsh/.zlogin', zshFile('.zlogin')],
  ['bash/init.bash', BASH_INIT],
  ['fish/init.fish', FISH_INIT],
  ['pwsh/init.ps1', PWSH_INIT],
  ['pr.sh', PR_LOOKUP],
]

/** The wrapper files by relative path (exported for tests). */
export function wrapperFiles(): ReadonlyArray<readonly [string, string]> {
  return FILES
}

// ── Installation and keys ────────────────────────────────────────────────────

/** How old a key file with no terminal in Core must be before it is pruned. */
const KEY_PRUNE_GRACE_MS = 60_000

export type ShellIntegration = Readonly<{
  /** The launch for one terminal: argv and the env to add. Null when the shell has no wrapper. */
  launch(input: {
    terminalId: string
    shellPath: string
    kind: ShellKind
    promptMode: PromptMode
    env?: Readonly<Record<string, string | undefined>>
  }): { argv: string[]; env: Record<string, string> } | null
  /**
   * The bash wrapper for a terminal whose shell runs in a sandbox's guest (adea#329): the files
   * the guest installs, their version and the terminal's key. Records the terminal as launched
   * with the wrapper, as `launch` does, so its pane keeps its command input across an app restart.
   */
  guestBash?(input: { terminalId: string; promptMode: PromptMode }): GuestBashWrapper
  /** The terminal's key (HMAC of the host secret and the terminal id). */
  keyFor(terminalId: string): string
  /** Removes the terminal's key file once its terminal is gone. */
  forget(terminalId: string): void
  /**
   * Removes the key files of terminals not in `held` (the terminal ids Core still holds), left by
   * terminals that ended while Adea was closed or before keys were removed at exit. A key written
   * in the last minute is kept: its terminal may still be starting.
   */
  prune?(held: ReadonlySet<string>): void
  /**
   * Whether this terminal was launched with the wrapper (its key file is still there), so a host
   * that never saw its first report (an app restart) knows the shell is wrapped.
   */
  launched?(terminalId: string): boolean
  /** The prompt mode a launched terminal's shell was started in. */
  promptMode?(terminalId: string): PromptMode
}>

/** ADEA's bash wrapper as a sandbox guest installs it (`ShellIntegration.guestBash`). */
export type GuestBashWrapper = Readonly<{
  version: string
  init: string
  prLookup: string
  key: string
  promptMode: PromptMode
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
export function createShellIntegration(
  runtimeRoot: string,
  options: Readonly<{ platform?: NodeJS.Platform }> = {}
): ShellIntegration {
  const platform = options.platform ?? process.platform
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
  // The wrapper's own small caches (the pull request for a branch), never anything secret.
  const cacheDir = join(root, 'cache')
  ownerOnlyDir(cacheDir)
  const keyFor = (terminalId: string) =>
    createHmac('sha256', secret).update(`adea.terminal:${terminalId}`).digest('hex').slice(0, 32)
  const keyPath = (terminalId: string) => join(keysDir, terminalId.replace(/[^0-9a-f-]/gi, ''))
  /** Beside the key of a terminal that keeps its own prompt; the next app process reads it. */
  const shellViewPath = (terminalId: string) => `${keyPath(terminalId)}.shell`
  const writeKey = (terminalId: string, promptMode: PromptMode) => {
    writeOwnerOnly(keyPath(terminalId), `${keyFor(terminalId)}\n`)
    if (promptMode === 'shell') writeOwnerOnly(shellViewPath(terminalId), '')
  }

  return {
    keyFor,
    guestBash({ terminalId, promptMode }) {
      writeKey(terminalId, promptMode)
      return {
        version,
        init: BASH_INIT,
        prLookup: PR_LOOKUP,
        key: keyFor(terminalId),
        promptMode,
      }
    },
    forget(terminalId) {
      rmSync(keyPath(terminalId), { force: true })
      rmSync(shellViewPath(terminalId), { force: true })
    },
    launched(terminalId) {
      return existsSync(keyPath(terminalId))
    },
    promptMode(terminalId) {
      return existsSync(shellViewPath(terminalId)) ? 'shell' : 'adea'
    },
    prune(held) {
      const fresh = Date.now() - KEY_PRUNE_GRACE_MS
      for (const name of readdirSync(keysDir)) {
        if (held.has(name.replace(/\.shell$/, ''))) continue
        const path = join(keysDir, name)
        try {
          if (statSync(path).mtimeMs < fresh) rmSync(path, { force: true })
        } catch {
          /* gone meanwhile */
        }
      }
    },
    launch({ terminalId, shellPath, kind, promptMode, env = {} }) {
      if (!integratedShell(kind)) return null
      writeKey(terminalId, promptMode)
      const common = {
        ADEA_SHELL_KEY_FILE: keyPath(terminalId),
        ADEA_PROMPT_MODE: promptMode,
        ADEA_SHELL_HELPERS: dir,
        ADEA_SHELL_CACHE: cacheDir,
      }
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
      if (kind === 'pwsh') {
        // pwsh reads -l (login) only as its first argument, and only outside Windows.
        return {
          argv: [
            shellPath,
            ...(platform === 'win32' ? [] : ['-l']),
            '-NoLogo',
            '-NoExit',
            '-Command',
            pwshLoader(join(dir, 'pwsh', 'init.ps1')),
          ],
          env: common,
        }
      }
      return {
        argv: [shellPath, '-l', '--init-command', fishLoader(join(dir, 'fish', 'init.fish'))],
        env: common,
      }
    },
  }
}

// ── Stream filter ────────────────────────────────────────────────────────────

const ESC = 0x1b
const BEL = 0x07
const OSC = 0x5d
const PREFIX = [ESC, 0x5d, 0x36, 0x39, 0x37] // ESC ] 6 9 7
const MAX_SEQUENCE = 8192
const MAX_PAYLOAD = 2048

/**
 * Whether a chunk that starts outside a sequence can begin one: an ESC that introduces a
 * control string, or an ESC in the last position, whose next byte decides in the next chunk.
 * An ESC that begins anything else (a CSI such as `ESC [32m`) cannot, and passes through whole.
 */
function mayStartShellSequence(bytes: Uint8Array): boolean {
  const last = bytes.length - 1
  for (let at = bytes.indexOf(ESC); at >= 0; at = bytes.indexOf(ESC, at + 1)) {
    if (at === last) return true
    if (bytes[at + 1] === OSC) return true
  }
  return false
}

export type VerifiedShellEvent = Readonly<{ kind: ShellEventKind; payload: string }>

/**
 * The working directory relative to the worktree root, for the renderer's Files tree: '.' is the
 * root, '' is outside it. The host writes this event itself after each verified P; a shell can
 * never send one (W is not a wrapper event kind).
 */
export function worktreeRelativeCwd(cwd: string, root: string): string {
  if (WINDOWS_ABSOLUTE.test(root)) return windowsRelativeCwd(cwd, root)
  const base = root.length > 1 ? root.replace(/\/+$/, '') : root
  if (cwd === base || cwd === `${base}/`) return '.'
  if (!cwd.startsWith(`${base}/`)) return ''
  const relative = cwd.slice(base.length + 1).replace(/\/+$/, '')
  return relative.split('/').some((segment) => segment === '..' || segment === '') ? '' : relative
}

/** A drive-letter (C:\ or C:/) or UNC (\\server) path. */
const WINDOWS_ABSOLUTE = /^(?:[A-Za-z]:[\\/]|\\\\[^\\/])/

/** Whether a reported folder is absolute: a POSIX path, or a Windows drive or UNC path. */
export function isAbsoluteCwd(path: string): boolean {
  return path.startsWith('/') || WINDOWS_ABSOLUTE.test(path)
}

/**
 * worktreeRelativeCwd for Windows folders: either separator, compared without case as Windows
 * does. The result uses '/' like every relative path the renderer receives.
 */
function windowsRelativeCwd(cwd: string, root: string): string {
  const normal = (path: string) => path.replaceAll('/', '\\').replace(/\\+$/, '')
  const base = normal(root)
  const path = normal(cwd)
  if (!WINDOWS_ABSOLUTE.test(cwd)) return ''
  if (path.toLowerCase() === base.toLowerCase()) return '.'
  const prefix = `${base}\\`
  if (!path.toLowerCase().startsWith(prefix.toLowerCase())) return ''
  const segments = path.slice(prefix.length).split('\\')
  return segments.some((segment) => segment === '..' || segment === '.' || segment === '')
    ? ''
    : segments.join('/')
}

const textDecoder = new TextDecoder('utf-8', { fatal: false })
const textEncoder = new TextEncoder()

function sanitize(text: string): string {
  // oxlint-disable-next-line no-control-regex
  return text.replace(/[\x00-\x1f\x7f-\x9f]/g, ' ').slice(0, MAX_PAYLOAD)
}

/** The sequence the renderer receives for one verified event. */
export function encodeVerifiedEvent(
  event: VerifiedShellEvent | Readonly<{ kind: 'W' | 'F'; payload: string }>
): Uint8Array {
  return textEncoder.encode(`\x1b]6974;${event.kind};${sanitize(event.payload)}\x07`)
}

function keysMatch(expected: string, actual: string): boolean {
  const a = Buffer.from(expected)
  const b = Buffer.from(actual)
  return a.length === b.length && timingSafeEqual(a, b)
}

/** The event kinds that describe the shell's state rather than a moment in its output. */
const STATE_EVENT_KINDS = ['S', 'P', 'G', 'N'] as const

/**
 * The shell's last reported state (shell and prompt mode, folder, branch, Node version), as the
 * verified sequences a renderer receives. Core repaints only the current screen when a viewer
 * attaches, so the wrapper's events from before the attach are gone; a renderer attaching again
 * gets these first, so its toolbar and Files tree know where the shell is before the next prompt.
 */
export function encodeShellState(
  latest: ReadonlyMap<string, string>,
  worktreeRoot?: string
): Uint8Array {
  const parts: Uint8Array[] = []
  for (const kind of STATE_EVENT_KINDS) {
    const payload = latest.get(kind)
    if (payload === undefined) continue
    parts.push(encodeVerifiedEvent({ kind, payload }))
    if (kind === 'P' && worktreeRoot !== undefined && isAbsoluteCwd(payload))
      parts.push(
        encodeVerifiedEvent({ kind: 'W', payload: worktreeRelativeCwd(payload, worktreeRoot) })
      )
  }
  // Prompt context (X) is kept per field, under "X:<field>".
  for (const [key, value] of latest)
    if (key.startsWith('X:'))
      parts.push(encodeVerifiedEvent({ kind: 'X', payload: `${key.slice(2)}=${value}` }))
  // A command still running (a harness typed at the first prompt, a dev server): its prompt and
  // start, so the pane knows a program has the keys and keeps its command input out of the way.
  // Otherwise, if the shell already reached a prompt (A), replay A so a pane attaching later
  // (a split sandbox pane whose guest shell already drew its prompt, or a reattach) does not
  // wait for a prompt that already happened.
  const running = latest.get(RUNNING_COMMAND_KEY)
  if (running !== undefined)
    parts.push(
      encodeVerifiedEvent({ kind: 'A', payload: '' }),
      encodeVerifiedEvent({ kind: 'C', payload: running })
    )
  else if (latest.has(PROMPT_READY_KEY)) parts.push(encodeVerifiedEvent({ kind: 'A', payload: '' }))
  // The process in front of the shell (from Core, not the wrapper), after the command it ran.
  const foreground = latest.get(FOREGROUND_STATE_KEY)
  if (foreground !== undefined) parts.push(encodeVerifiedEvent({ kind: 'F', payload: foreground }))
  const out = new Uint8Array(parts.reduce((size, part) => size + part.length, 0))
  let offset = 0
  for (const part of parts) {
    out.set(part, offset)
    offset += part.length
  }
  return out
}

/** The longest window title replayed to a renderer that attaches again. */
const MAX_WINDOW_TITLE = 256

/**
 * The window title a program set (OSC 0 or 2, which Core keeps), as the sequence that sets it
 * again: Core repaints only the screen when a viewer attaches, so a reattached pane would otherwise
 * not know the file Neovim has open until Neovim sets its title again. Empty when there is none.
 */
export function encodeWindowTitle(title: string | undefined): Uint8Array {
  // oxlint-disable-next-line no-control-regex
  const text = (title ?? '').replace(/[\x00-\x1f\x7f-\x9f]/g, ' ').trim()
  if (!text) return new Uint8Array(0)
  return textEncoder.encode(`\x1b]2;${text.slice(0, MAX_WINDOW_TITLE)}\x07`)
}

/**
 * What a new terminal's shell will report at its first prompt, known before it starts: its shell
 * and prompt mode (S), its folder (P) and the branch checked out there (G). The shell reports them
 * as it starts, which is often before a pane has attached to read them; Core repaints only the
 * screen on attach, so a pane attaching later read no folder, branch or shell until the first
 * command ran. The host keeps this seed until the shell's own reports replace it.
 */
export function initialShellState(input: {
  shell: string
  promptMode: PromptMode
  cwd: string
  /** Empty when the folder is known to be outside any repository. */
  branch?: string | undefined
  /** Live foreground command running in the shell (e.g. recovered from Core after a restart). */
  command?: string | undefined
  /** The name of the process in front of the shell now, as Core reports it. */
  foreground?: string | undefined
  /** True when recovering an existing idle shell whose first prompt already drew. */
  promptReady?: boolean | undefined
}): Map<string, string> {
  const state = new Map<string, string>([
    ['S', `${input.shell};${input.promptMode}`],
    ['P', input.cwd],
  ])
  if (input.branch !== undefined) state.set('G', input.branch)
  if (input.command) state.set(RUNNING_COMMAND_KEY, input.command)
  else if (input.promptReady) state.set(PROMPT_READY_KEY, '')
  if (input.foreground) state.set(FOREGROUND_STATE_KEY, input.foreground)
  return state
}

/**
 * Where the state map keeps the name of the process in the terminal's foreground (Core's report,
 * sent to the renderer as F): kept apart from the shell's own events, which never set it.
 */
export const FOREGROUND_STATE_KEY = 'F'

/** Where the state map keeps the command running now, from its start (C) to its end (D or A). */
export const RUNNING_COMMAND_KEY = 'C'

/** Whether a command runs in the shell now, as its verified events say. */
export function shellRunsCommand(state: ReadonlyMap<string, string> | undefined): boolean {
  return state?.has(RUNNING_COMMAND_KEY) === true
}

/** Set once the shell has drawn a prompt (A) and cleared when a command starts (C) or finishes (D). */
const PROMPT_READY_KEY = 'A'

/** Whether a verified event is one `encodeShellState` keeps (a command's start and end too). */
export function isShellStateEvent(kind: string): boolean {
  return (
    kind === 'X' ||
    kind === 'A' ||
    kind === 'C' ||
    kind === 'D' ||
    (STATE_EVENT_KINDS as readonly string[]).includes(kind)
  )
}

/**
 * Records a state event in the map `encodeShellState` reads: prompt context per field, and the
 * command running now (set when it starts, cleared when it finishes or the next prompt shows).
 */
export function rememberShellState(latest: Map<string, string>, event: VerifiedShellEvent): void {
  if (event.kind === 'C') {
    latest.delete(PROMPT_READY_KEY)
    latest.set(RUNNING_COMMAND_KEY, event.payload)
    return
  }
  if (event.kind === 'A') {
    latest.delete(RUNNING_COMMAND_KEY)
    latest.set(PROMPT_READY_KEY, '')
    return
  }
  if (event.kind === 'D') {
    latest.delete(RUNNING_COMMAND_KEY)
    latest.delete(PROMPT_READY_KEY)
    return
  }
  if (event.kind !== 'X') {
    latest.set(event.kind, event.payload)
    return
  }
  const separator = event.payload.indexOf('=')
  if (separator <= 0) return
  const field = event.payload.slice(0, separator)
  const value = event.payload.slice(separator + 1)
  if (value === '') latest.delete(`X:${field}`)
  else latest.set(`X:${field}`, value)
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
  /** Source bytes represented in output, excluding discarded or still-buffered input. */
  filterWithSource(bytes: Uint8Array): { bytes: Uint8Array; sourceBytes: number }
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
    if (event.kind !== 'P' || worktreeRoot === undefined || !isAbsoluteCwd(payload)) return encoded
    const relative = encodeVerifiedEvent({
      kind: 'W',
      payload: worktreeRelativeCwd(payload, worktreeRoot),
    })
    const both = new Uint8Array(encoded.length + relative.length)
    both.set(encoded)
    both.set(relative, encoded.length)
    return both
  }

  function filterWithSource(bytes: Uint8Array) {
    // Outside a sequence nothing but ESC changes the output, and only an ESC that
    // introduces a control string (ESC ]) can start one. Coloured output and TUI
    // repaints spend their escapes on CSI (ESC [), so the whole chunk passes
    // through untouched instead of being rebuilt byte by byte.
    if (state === 0 && !mayStartShellSequence(bytes)) return { bytes, sourceBytes: bytes.length }
    const out: number[] = []
    let sourceBytes = 0
    const flushHeld = () => {
      sourceBytes += held.length
      for (const byte of held) out.push(byte)
      held = []
    }
    for (let index = 0; index < bytes.length; index++) {
      const byte = bytes[index]!
      if (state === 0) {
        if (byte === ESC) {
          held = [byte]
          state = 1
        } else {
          out.push(byte)
          sourceBytes++
        }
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
          if (event) {
            sourceBytes += held.length + 2
            for (const b of event) out.push(b)
          }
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
        if (event) {
          sourceBytes += held.length + 1
          for (const b of event) out.push(b)
        }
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
    return { bytes: Uint8Array.from(out), sourceBytes }
  }

  return {
    pending: () => held.length + Number(sawEscInside),
    filter: (bytes) => filterWithSource(bytes).bytes,
    filterWithSource,
  }
}
