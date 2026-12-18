// The "Adea (Dev)" launcher app (macOS): what the Dock, Spotlight and Launchpad open.
//
// It is an AppleScript applet, so it is a real app: it shows in the Dock the moment it is clicked
// and puts up a progress window ("Starting Adea (Dev)", with the step the runner is on) until the
// developer app's window is up, then quits and leaves the Dock to that window. The framework's
// launcher was a shell script marked LSUIElement: no Dock icon and nothing on screen for a minute,
// so the only thing a user could pin was the inner build bundle, which cannot start on its own.
//
// The applet starts a supervisor (Contents/Resources/run-dev.sh) detached from itself. The
// supervisor runs the runner command from the checkout in a login shell, so it finds bun on the
// terminal's PATH, and starts it again when it asks (exit 75, after a dependency update) or when it
// crashes (exit 128 and above, a signal or an abort such as running out of memory), with backoff.
// A click while it runs brings the window forward instead of starting a second copy.
//
// The pure parts (the supervisor script and the applet source) are exported for the tests;
// `installLauncher` does the macOS-only file work.
//
// The file work runs on Effect here (host tooling); apps/desktop/scripts/live-launcher.ts re-exports
// this module, so the desktop root itself never imports the runtime.
import { spawnSync, type SpawnSyncReturns } from 'node:child_process'
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { Effect } from 'effect'

import { HostOperationFailure, hostSync, runHostSync } from '../tooling/host-effect.ts'

/** POSIX shell single quoting. */
export const shellQuote = (value: string): string => `'${String(value).replaceAll("'", `'\\''`)}'`

/** An AppleScript string literal. */
export const appleScriptString = (value: string): string =>
  `"${String(value).replaceAll('\\', '\\\\').replaceAll('"', '\\"')}"`

/** Commands of the launcher's own processes; the runner's bundle reaping must leave these alone. */
export const LAUNCHER_PROCESS_MARKERS: readonly string[] = [
  '/Contents/MacOS/applet',
  '/Contents/Resources/run-dev.sh',
  // The framework's earlier shell-script launcher.
  '/Contents/MacOS/developer-app',
]

/** Whether a `ps` command line belongs to the launcher rather than the developer app's bundle. */
export const isLauncherProcess = (command: string): boolean =>
  LAUNCHER_PROCESS_MARKERS.some((marker) => command.includes(marker))

/**
 * What a runner's command line has: `bun run desktop:live` or `desktop:main` from a terminal. Both
 * extensions are matched: the checkout runs the `.ts` runner, a worktree pinned to an older
 * origin/main still runs its `.mjs` one.
 */
export const RUNNER_PATTERN = 'apps/desktop/scripts/live(-main)?[.](mjs|ts)'

export type SupervisorScriptOptions = {
  name: string
  checkout: string
  command: readonly string[]
  log: string
  stateDir: string
  runnerPattern?: string
}

/**
 * The supervisor: `run-dev.sh` starts the runner and keeps it running; `--status`, `--stop`,
 * `--progress` and `--tail` are what the applet asks it. A runner counts only when it runs in this
 * checkout (`runnerPattern` in its command line, the checkout its working directory): another
 * checkout's app is not this one.
 */
export function supervisorScript({
  name,
  checkout,
  command,
  log,
  stateDir,
  runnerPattern = RUNNER_PATTERN,
}: SupervisorScriptOptions): string {
  const title = name.replaceAll('"', '')
  return `#!/bin/zsh -l
# ${title}'s supervisor, written by \`bun run desktop:live:install\`; reinstall to change it.
state=${shellQuote(stateDir)}
log=${shellQuote(log)}
checkout=${shellQuote(checkout)}
pidfile="$state/supervisor.pid"
mkdir -p "$state"

supervising() { [[ -f $pidfile ]] && kill -0 "$(<"$pidfile")" 2>/dev/null }
# A runner started from a terminal in this checkout owns the app as much as this supervisor does.
# Its command line has a relative path, so the checkout is its working directory.
runner() {
  local pid dir
  for pid in $(pgrep -f ${shellQuote(runnerPattern)} 2>/dev/null); do
    if [[ -d /proc/$pid ]]; then dir=$(readlink "/proc/$pid/cwd" 2>/dev/null)
    else dir=$(lsof -a -p $pid -d cwd -Fn 2>/dev/null | sed -n 's/^n//p'); fi
    # Quoted: a checkout path is a literal, not a pattern ("Adea (Dev)").
    [[ -n $dir && "\${dir:A}" == "\${checkout:A}" ]] && return 0
  done
  return 1
}
notify() {
  osascript -e "display notification \\"$1\\" with title \\"${title}\\"" >/dev/null 2>&1
}

# The window is up once the shell said so (\`desktop shell: window up\`) since this launch's last start.
window_up() {
  [[ -f $log ]] && awk '/^launcher: (starting|the app exited)|desktop live: the shell exited/ { up = 0 } /desktop shell: window up/ { up = 1 } END { exit !up }' "$log"
}
# A developer bundle opened on its own asks for a start (shell/src/developer-handoff.ts); the ask
# is good for a minute and for one launch.
handoff="$state/start-requested"

case "$1" in
  # ready: the window is up. starting: this supervisor runs the app, no window yet. running: a
  # runner from a terminal runs it (its log is not ours to read). stopped: nothing runs it.
  --status)
    if supervising; then if window_up; then print ready; else print starting; fi
    elif runner; then print running
    else print stopped; fi
    exit 0 ;;
  --take-handoff)
    fresh=($handoff(Nms-61))
    rm -f "$handoff"
    (( \${#fresh} )) && print start
    exit 0 ;;
  --stop) supervising && kill -TERM "$(<"$pidfile")"; exit 0 ;;
  --progress) grep -E '^(desktop (live|main):|installing)' "$log" 2>/dev/null | tail -n 1 | cut -c1-140; exit 0 ;;
  --tail) tail -n 12 "$log" 2>/dev/null; exit 0 ;;
esac

if supervising || runner; then exit 0; fi
print $$ > "$pidfile"
child=0
stop() {
  (( child > 0 )) && kill -TERM $child 2>/dev/null && wait $child 2>/dev/null
  rm -f "$pidfile"
  exit 0
}
trap stop TERM INT HUP

# One log per launch, the previous one kept beside it.
[[ -f $log ]] && mv -f "$log" "$log.1"
cd "$checkout" || { notify "The checkout is missing: ${checkout.replaceAll('"', '')}"; rm -f "$pidfile"; exit 1 }

crashes=()
delay=2
while true; do
  started=$SECONDS
  print "launcher: starting $(date '+%Y-%m-%d %H:%M:%S')" >> "$log"
  ${command.map(shellQuote).join(' ')} >> "$log" 2>&1 &
  child=$!
  wait $child
  code=$?
  child=0
  # 75: the runner asks to be started again (dependencies changed).
  (( code == 75 )) && continue
  (( code == 0 )) && break
  if (( code < 128 )); then
    # A refusal (the checkout does not parse, local edits in the worktree): starting again would
    # only refuse again.
    print "launcher: the app stopped (exit $code)" >> "$log"
    notify "Stopped (exit $code). The log says why: ~/Library/Logs/${title}.log"
    break
  fi
  (( SECONDS - started >= 300 )) && delay=2
  recent=()
  for at in $crashes; do (( SECONDS - at < 600 )) && recent+=($at); done
  crashes=($recent $SECONDS)
  if (( \${#crashes} > 5 )); then
    print "launcher: the app crashed \${#crashes} times in 10 minutes (last exit $code); not starting it again" >> "$log"
    notify "Crashed \${#crashes} times in 10 minutes; not starting it again. See ~/Library/Logs/${title}.log"
    break
  fi
  print "launcher: the app exited ($code); starting it again in \${delay}s" >> "$log"
  sleep $delay
  (( delay = delay * 2 > 60 ? 60 : delay * 2 ))
done
rm -f "$pidfile"
`
}

/**
 * Words AppleScript already means something by: its reserved words, its built-in constants and the
 * Standard Additions terms an applet sees. A handler or variable named one of them does not compile
 * (`ask` is the `saving ask` constant: "Expected function name ... but found application constant").
 */
export const APPLESCRIPT_RESERVED: ReadonlySet<string> = new Set(
  `about above after against and anything apart around as aside ask at back before beginning behind
  below beneath beside between but by case considering contain contains continue copy current
  diacriticals div does eighth else end equal equals error every exit expansion false fifth first for
  fourth from front get given global hyphens id if ignoring in instead into is it its last linefeed
  local me middle missing mod my ninth no not of on onto or out over pi prop property punctuation
  put quote ref reference repeat result return returning script second set seventh since sixth some
  space tab tell tenth text that the then third through thru timeout times to transaction true try
  until version where while whose with without yes
  activate beep choose close count delay display do exists launch load log make offset open path
  print quit random read reopen round run save say store summarize write`.split(/\s+/)
)

/** The handler events an applet may define with a reserved name: `on run`, `on open` and so on. */
const APPLESCRIPT_EVENT_HANDLERS = new Set(['run', 'open', 'reopen', 'quit', 'idle'])

/** The names a script defines (handlers, properties, variables) that clash with AppleScript's own. */
export function appleScriptNameClashes(source: string): string[] {
  const clashes = new Set<string>()
  const definitions: readonly (readonly [RegExp, boolean])[] = [
    [/^\s*on\s+([A-Za-z_]\w*)/gm, true],
    [/^\s*to\s+([A-Za-z_]\w*)\s*\(/gm, true],
    [/^\s*property\s+([A-Za-z_]\w*)\s*:/gm, false],
    [/\bset\s+([A-Za-z_]\w*)\s+to\b/g, false],
    [/\brepeat\s+with\s+([A-Za-z_]\w*)\b/g, false],
  ]
  for (const [pattern, handler] of definitions)
    for (const [, name] of source.matchAll(pattern)) {
      const word = name.toLowerCase()
      if (handler && (word === 'error' || APPLESCRIPT_EVENT_HANDLERS.has(word))) continue
      if (APPLESCRIPT_RESERVED.has(word)) clashes.add(name)
    }
  // A handler's parameters are names too.
  for (const [, list] of source.matchAll(/^\s*(?:on|to)\s+[A-Za-z_]\w*\s*\(([^)]*)\)/gm))
    for (const name of list.split(',').map((part) => part.trim()))
      if (name && APPLESCRIPT_RESERVED.has(name.toLowerCase())) clashes.add(name)
  return [...clashes]
}

export type AppletSourceOptions = { name: string; windowIdentifier: string; log: string }

/** The applet: start (or find) the supervisor, show progress until the window is up, then quit. */
export function appletSource({ name, windowIdentifier, log }: AppletSourceOptions): string {
  const title = appleScriptString(name)
  return `-- ${name}'s launcher, written by \`bun run desktop:live:install\`; reinstall to change it.
property windowId : ${appleScriptString(windowIdentifier)}

on supervisor()
	return quoted form of (POSIX path of (path to me) & "Contents/Resources/run-dev.sh")
end supervisor

on askSupervisor(question)
	try
		-- Questions need no login shell; only the start does (bun on the terminal's PATH).
		return do shell script "/bin/zsh " & my supervisor() & " " & question
	on error
		return ""
	end try
end askSupervisor

on appRunning()
	try
		return application id windowId is running
	on error
		return false
	end try
end appRunning

-- The window is up when the supervisor saw the shell report it, or when a runner from a terminal
-- runs the app. A process alone is not a window: the bundle that handed its launch here is still
-- exiting when this opens, and activating it fails (-609) or hangs.
on windowUp(supervisorState)
	if supervisorState is "ready" then return true
	return supervisorState is "running" and my appRunning()
end windowUp

on isSupervised(supervisorState)
	return supervisorState is in {"ready", "starting", "running"}
end isSupervised

on focusWindow()
	try
		with timeout of 5 seconds
			tell application id windowId to activate
		end timeout
	on error number errorNumber
		-- -600 (not running), -609 (connection invalid), -1712 (timed out): an app that is exiting
		-- or not up yet. Nothing to bring forward, and nothing worth an alert.
		if errorNumber is not in {-600, -609, -1712} then log "focus failed: " & errorNumber
	end try
end focusWindow

on run
	-- A developer bundle opened on its own handed its launch here: start, whatever is running.
	set handedOff to (my askSupervisor("--take-handoff") is "start")
	set supervisorState to my askSupervisor("--status")
	if not handedOff and my windowUp(supervisorState) then
		my focusWindow()
		return
	end if
	if not my isSupervised(supervisorState) then
		do shell script "/usr/bin/nohup /bin/zsh -l " & my supervisor() & " >/dev/null 2>&1 &"
	end if
	set progress total steps to -1
	set progress completed steps to 0
	set progress description to "Starting " & ${title}
	set progress additional description to "Preparing the checkout"
	-- The supervisor's login shell can take a few seconds to write its pid: "stopped" counts as a
	-- failure only once it was seen running, or after 30 seconds.
	set seenRunning to false
	set waited to 0
	-- Polls in a row that found the app's process: the fallback when no "window up" line comes.
	set upPolls to 0
	try
		repeat
			delay 1
			set waited to waited + 1
			set supervisorState to my askSupervisor("--status")
			if my windowUp(supervisorState) then exit repeat
			if supervisorState is "starting" and my appRunning() then
				set upPolls to upPolls + 1
				if upPolls > 4 then exit repeat
			else
				set upPolls to 0
			end if
			set supervising to my isSupervised(supervisorState)
			if supervising then set seenRunning to true
			if not supervising and (seenRunning or waited > 30) then
				set lastLines to my askSupervisor("--tail")
				display alert (${title} & " did not start") message lastLines as critical buttons {"Open Log", "OK"} default button "OK"
				if button returned of result is "Open Log" then do shell script "/usr/bin/open -a Console " & quoted form of ${appleScriptString(log)}
				return
			end if
			set stepLine to my askSupervisor("--progress")
			if stepLine is not "" then set progress additional description to stepLine
		end repeat
		my focusWindow()
	on error number -128
		-- Stop in the progress window: stop the app that was starting.
		my askSupervisor("--stop")
	end try
end run
`
}

export type LauncherPaths = { app: string; log: string; stateDir: string }

export type LauncherPathsOptions = { name: string; directory?: string; home?: string }

/** The launcher's paths for an install directory. */
export function launcherPaths({
  name,
  directory = '/Applications',
  home = homedir(),
}: LauncherPathsOptions): LauncherPaths {
  return {
    app: join(directory, `${name}.app`),
    log: join(home, 'Library', 'Logs', `${name}.log`),
    stateDir: join(home, 'Library', 'Application Support', 'Adea Live', 'launcher'),
  }
}

const LSREGISTER =
  '/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister'

/** A command run to completion, its output as text. */
const runCommand = (
  command: string,
  args: readonly string[]
): Effect.Effect<SpawnSyncReturns<string>, HostOperationFailure> =>
  hostSync(() => spawnSync(command, [...args], { encoding: 'utf8' }))

/** A command whose output and status nobody reads: a best-effort step. */
const runQuietly = (
  command: string,
  args: readonly string[]
): Effect.Effect<void, HostOperationFailure> =>
  hostSync(() => {
    spawnSync(command, [...args], { stdio: 'ignore' })
  })

function must(
  result: SpawnSyncReturns<string>,
  what: string
): Effect.Effect<void, HostOperationFailure> {
  return result.status === 0
    ? Effect.void
    : Effect.fail(
        new HostOperationFailure(
          new Error(
            `${what} failed: ${(result.stderr ?? '').toString().trim() || `exit ${result.status}`}`
          )
        )
      )
}

/** `swapInto` as a host program: the original rename error is kept for the caller. */
export const swapIntoEffect = (
  staged: string,
  target: string
): Effect.Effect<void, HostOperationFailure> =>
  Effect.gen(function* () {
    const aside = `${target}.replaced-${process.pid}`
    const hadOld = yield* hostSync(() => statSync(target, { throwIfNoEntry: false }) !== undefined)
    yield* hostSync(() => rmSync(aside, { recursive: true, force: true }))
    if (hadOld) yield* hostSync(() => renameSync(target, aside))
    yield* hostSync(() => renameSync(staged, target)).pipe(
      Effect.tapError(() => (hadOld ? hostSync(() => renameSync(aside, target)) : Effect.void))
    )
    yield* hostSync(() => rmSync(aside, { recursive: true, force: true }))
  })

/**
 * Move `staged` to `target`, replacing what is there. Until the new bundle is in place the old one
 * stays where it was (renamed aside for a moment), and if the move fails it goes back.
 */
export function swapInto(staged: string, target: string): void {
  runHostSync(swapIntoEffect(staged, target))
}

export type InstallLauncherOptions = {
  name: string
  identifier: string
  windowIdentifier: string
  checkout: string
  command: readonly string[]
  icon?: string | undefined
  directory?: string | undefined
}

/** The launcher's icon, rendered from `icon` into the applet's resources. */
const installIconEffect = (
  icon: string,
  work: string,
  resources: string,
  plist: string
): Effect.Effect<void, HostOperationFailure> =>
  Effect.gen(function* () {
    const iconset = join(work, 'AppIcon.iconset')
    yield* hostSync(() => mkdirSync(iconset))
    for (const size of [16, 32, 128, 256, 512])
      for (const [scale, suffix] of [
        [1, ''],
        [2, '@2x'],
      ] as const) {
        const pixels = String(Math.min(size * scale, 1024))
        yield* runQuietly('sips', [
          '-z',
          pixels,
          pixels,
          icon,
          '--out',
          join(iconset, `icon_${size}x${size}${suffix}.png`),
        ])
      }
    // osacompile's applet names its icon `applet` (CFBundleIconFile); replace that file.
    yield* runQuietly('iconutil', ['-c', 'icns', iconset, '-o', join(resources, 'applet.icns')])
    // A newer applet also carries its icon in an asset catalog, which macOS prefers.
    yield* hostSync(() => rmSync(join(resources, 'Assets.car'), { force: true }))
    yield* runQuietly('plutil', ['-remove', 'CFBundleIconName', plist])
  })

/** `installLauncher` as a host program; the staging and work directories go whatever happens. */
export const installLauncherEffect = ({
  name,
  identifier,
  windowIdentifier,
  checkout,
  command,
  icon,
  directory,
}: InstallLauncherOptions): Effect.Effect<{ app: string; log: string }, HostOperationFailure> =>
  Effect.gen(function* () {
    if (process.platform !== 'darwin')
      return yield* Effect.fail(
        new HostOperationFailure(new Error('The developer app launcher is macOS-only'))
      )
    const { app, log, stateDir } = launcherPaths({ name, directory })
    const work = yield* hostSync(() => mkdtempSync(join(tmpdir(), 'adea-dev-launcher-')))
    // Beside the target, so the final move is a rename on the same volume.
    const staged = join(dirname(app), `.${name}.installing-${process.pid}.app`)
    const build = Effect.gen(function* () {
      yield* hostSync(() => mkdirSync(dirname(app), { recursive: true }))
      yield* hostSync(() => rmSync(staged, { recursive: true, force: true }))
      const source = join(work, 'launcher.applescript')
      yield* hostSync(() => writeFileSync(source, appletSource({ name, windowIdentifier, log })))
      yield* must(yield* runCommand('osacompile', ['-o', staged, source]), 'osacompile')

      const resources = join(staged, 'Contents', 'Resources')
      const script = join(resources, 'run-dev.sh')
      yield* hostSync(() => {
        writeFileSync(script, supervisorScript({ name, checkout, command, log, stateDir }))
        chmodSync(script, 0o755)
      })

      const plist = join(staged, 'Contents', 'Info.plist')
      for (const [key, value] of [
        ['CFBundleIdentifier', identifier],
        ['CFBundleName', name],
        ['CFBundleDisplayName', name],
      ])
        yield* must(
          yield* runCommand('plutil', ['-replace', key, '-string', value, plist]),
          `plutil ${key}`
        )
      // A Dock app, never a background agent: the old launcher's LSUIElement is what hid it.
      yield* runQuietly('plutil', ['-remove', 'LSUIElement', plist])

      if (icon && (yield* hostSync(() => statSync(icon, { throwIfNoEntry: false }))))
        yield* installIconEffect(icon, work, resources, plist)

      // The edits above break osacompile's ad-hoc signature, and Apple silicon will not run an app
      // whose signature does not match: sign it again, ad hoc.
      yield* must(
        yield* runCommand('codesign', ['--force', '--deep', '--sign', '-', staged]),
        'codesign'
      )
      yield* swapIntoEffect(staged, app)
      yield* runQuietly(LSREGISTER, ['-f', app])
      yield* hostSync(() => mkdirSync(stateDir, { recursive: true }))
    })
    yield* build.pipe(
      Effect.ensuring(
        Effect.ignore(
          hostSync(() => {
            rmSync(staged, { recursive: true, force: true })
            rmSync(work, { recursive: true, force: true })
          })
        )
      )
    )
    return { app, log }
  })

/**
 * Install the launcher app (macOS): an applet named `name`, identifier `identifier`, that runs
 * `command` from `checkout`. It is built beside the installed one and replaces it only once it
 * compiled and was signed, so a failed install keeps the launcher that was there, and a Dock icon
 * pinned to the path stays.
 */
export function installLauncher(options: InstallLauncherOptions): { app: string; log: string } {
  return runHostSync(installLauncherEffect(options))
}
