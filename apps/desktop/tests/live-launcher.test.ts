import { describe, expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  DEVELOPER_WINDOW_UP_LINE,
  developerHandoffRequestPath,
} from '../shell/src/developer-handoff'
import {
  appleScriptNameClashes,
  appleScriptString,
  appletSource,
  isLauncherProcess,
  launcherPaths,
  shellQuote,
  supervisorScript,
  swapInto,
} from '../scripts/live-launcher.mjs'

const hasZsh = spawnSync('zsh', ['-c', 'true']).status === 0
const hasOsacompile =
  process.platform === 'darwin' &&
  spawnSync('osacompile', ['-h'], { stdio: 'ignore' }).error === undefined

const applet = () =>
  appletSource({
    name: 'Adea (Dev)',
    windowIdentifier: 'dev.adea.desktop.live',
    log: '/Users/me/Library/Logs/Adea (Dev).log',
  })

describe('developer app launcher', () => {
  test('the applet shows progress until the window is up and focuses a running one', () => {
    const source = applet()
    expect(source).toContain('property windowId : "dev.adea.desktop.live"')
    // A click while the window is up only brings it forward.
    expect(source.indexOf('tell application id windowId to activate')).toBeLessThan(
      source.indexOf('--status')
    )
    expect(source).toContain('set progress description to "Starting " & "Adea (Dev)"')
    expect(source).toContain('/usr/bin/nohup /bin/zsh -l')
    // Stop in the progress window stops what was starting.
    expect(source).toContain('on error number -128')
    expect(source).toContain('my askSupervisor("--stop")')
    expect(source).not.toContain('LSUIElement')
    // A supervisor still starting is not one that failed.
    expect(source).toContain('(seenRunning or waited > 30)')
  })

  test('the applet names nothing AppleScript reserves', () => {
    // `on ask(question)` is what failed to compile on macOS 27: `ask` is a constant.
    expect(appleScriptNameClashes(applet())).toEqual([])
    expect(appleScriptNameClashes('on ask(question)\nend ask\n')).toEqual(['ask'])
    expect(appleScriptNameClashes('on check(result)\nend check\n')).toEqual(['result'])
    expect(appleScriptNameClashes('set Delay to 1\nproperty yes : 2\n')).toEqual(['yes', 'Delay'])
    // Event handlers and `on error` use reserved names on purpose.
    expect(
      appleScriptNameClashes('on run\n\ttry\n\ton error number -128\n\tend try\nend run\n')
    ).toEqual([])
  })

  test.if(hasOsacompile)('the applet compiles', () => {
    const root = mkdtempSync(join(tmpdir(), 'adea-dev-launcher-'))
    try {
      const source = join(root, 'launcher.applescript')
      writeFileSync(source, applet())
      const compiled = spawnSync('osacompile', ['-o', join(root, 'Launcher.app'), source], {
        encoding: 'utf8',
      })
      expect(compiled.status).toBe(0)
      // osacompile signs the applet ad hoc and says so on stderr; anything else is a problem.
      const complaints = compiled.stderr
        .split('\n')
        .filter((line) => line.trim() && !line.includes('replacing existing signature'))
      expect(complaints).toEqual([])
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('an install replaces the launcher only with a finished one', () => {
    const root = mkdtempSync(join(tmpdir(), 'adea-dev-launcher-'))
    try {
      const target = join(root, 'Adea (Dev).app')
      const staged = join(root, '.Adea (Dev).installing.app')
      mkdirSync(join(target, 'Contents'), { recursive: true })
      writeFileSync(join(target, 'Contents', 'which'), 'old')

      // A staged bundle that is not there (the compile failed): the old launcher stays.
      expect(() => swapInto(staged, target)).toThrow()
      expect(readFileSync(join(target, 'Contents', 'which'), 'utf8')).toBe('old')

      mkdirSync(join(staged, 'Contents'), { recursive: true })
      writeFileSync(join(staged, 'Contents', 'which'), 'new')
      swapInto(staged, target)
      expect(readFileSync(join(target, 'Contents', 'which'), 'utf8')).toBe('new')
      expect(readdirSync(root)).toEqual(['Adea (Dev).app'])

      // The first install has nothing to replace.
      rmSync(target, { recursive: true })
      mkdirSync(staged)
      swapInto(staged, target)
      expect(readdirSync(root)).toEqual(['Adea (Dev).app'])
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('quotes paths for the shell and AppleScript', () => {
    expect(shellQuote("/Users/me/it's")).toBe(`'/Users/me/it'\\''s'`)
    expect(appleScriptString('a "b" \\c')).toBe('"a \\"b\\" \\\\c"')
    expect(
      launcherPaths({ name: 'Adea (Dev)', directory: '/Applications/ADEs', home: '/Users/me' })
    ).toEqual({
      app: '/Applications/ADEs/Adea (Dev).app',
      log: '/Users/me/Library/Logs/Adea (Dev).log',
      stateDir: '/Users/me/Library/Application Support/Adea Live/launcher',
    })
  })

  test("knows the launcher's own processes", () => {
    expect(isLauncherProcess('/Applications/ADEs/Adea (Dev).app/Contents/MacOS/applet')).toBe(true)
    expect(
      isLauncherProcess(
        '/bin/zsh -l /Applications/ADEs/Adea (Dev).app/Contents/Resources/run-dev.sh'
      )
    ).toBe(true)
    expect(
      isLauncherProcess('/x/build.noindex/dev-macos-arm64/Adea (Dev).app/Contents/MacOS/bun')
    ).toBe(false)
  })

  test.if(hasZsh)(
    'the supervisor restarts on 75 and on a crash, and stops on a clean exit',
    () => {
      const root = mkdtempSync(join(tmpdir(), 'adea-dev-launcher-'))
      try {
        const checkout = join(root, 'checkout dir')
        spawnSync('mkdir', ['-p', checkout])
        const log = join(root, 'Adea (Dev).log')
        const stateDir = join(root, 'state')
        const counter = join(root, 'runs')
        writeFileSync(log, 'previous launch\n')
        // Exits 134 (out of memory), then 75 (reinstall), then 0 (window closed).
        const run = `n=$(cat '${counter}' 2>/dev/null || echo 0); n=$((n+1)); echo $n > '${counter}'; echo "run $n in $PWD"; case $n in 1) exit 134;; 2) exit 75;; *) exit 0;; esac`
        const script = join(root, 'run-dev.sh')
        writeFileSync(
          script,
          supervisorScript({
            name: 'Adea (Dev)',
            checkout,
            command: ['sh', '-c', run],
            log,
            stateDir,
          })
        )
        const supervised = spawnSync('zsh', [script], { encoding: 'utf8', timeout: 20_000 })
        expect(supervised.status).toBe(0)
        expect(readFileSync(counter, 'utf8').trim()).toBe('3')
        const output = readFileSync(log, 'utf8')
        expect(output).toContain(`run 1 in ${checkout}`)
        expect(output).toContain('launcher: the app exited (134); starting it again in 2s')
        expect(output).toContain('run 3')
        expect(readFileSync(`${log}.1`, 'utf8')).toBe('previous launch\n')
        expect(existsSync(join(stateDir, 'supervisor.pid'))).toBe(false)
        expect(spawnSync('zsh', [script, '--status'], { encoding: 'utf8' }).stdout.trim()).toBe(
          'stopped'
        )
        expect(spawnSync('zsh', [script, '--progress'], { encoding: 'utf8' }).status).toBe(0)

        // A refusal (exit 1) is not retried.
        writeFileSync(counter, '')
        writeFileSync(
          script,
          supervisorScript({
            name: 'Adea (Dev)',
            checkout,
            command: ['sh', '-c', `echo x >> '${counter}'; exit 1`],
            log,
            stateDir,
          })
        )
        expect(spawnSync('zsh', [script], { encoding: 'utf8', timeout: 20_000 }).status).toBe(0)
        expect(readFileSync(counter, 'utf8').trim().split('\n')).toEqual(['x'])
        expect(readFileSync(log, 'utf8')).toContain('launcher: the app stopped (exit 1)')
      } finally {
        rmSync(root, { recursive: true, force: true })
      }
    },
    30_000
  )

  test.if(hasZsh)(
    "a terminal runner counts only in the supervisor's own checkout",
    async () => {
      const root = mkdtempSync(join(tmpdir(), 'adea-dev-launcher-'))
      const runners: ReturnType<typeof Bun.spawn>[] = []
      try {
        const checkout = join(root, 'Adea (Dev) [checkout]')
        const elsewhere = join(root, 'another checkout')
        mkdirSync(checkout)
        mkdirSync(elsewhere)
        const script = join(root, 'run-dev.sh')
        writeFileSync(
          script,
          supervisorScript({
            name: 'Adea (Dev)',
            checkout,
            command: ['true'],
            log: join(root, 'Adea (Dev).log'),
            stateDir: join(root, 'state'),
          })
        )
        const status = () =>
          spawnSync('zsh', [script, '--status'], { encoding: 'utf8' }).stdout.trim()
        // What `bun run desktop:live` looks like to pgrep: the runner's relative path, run from
        // the checkout. `; true` keeps sh from exec'ing sleep, so the command line keeps the path.
        const startRunner = (cwd: string) => {
          const runner = Bun.spawn(
            ['sh', '-c', 'sleep 30; true', 'apps/desktop/scripts/live.mjs'],
            {
              cwd,
              stdout: 'ignore',
              stderr: 'ignore',
            }
          )
          runners.push(runner)
          return Bun.sleep(200)
        }

        // Another checkout's app (the developer's real Adea (Dev), say) is not this one.
        await startRunner(elsewhere)
        expect(status()).toBe('stopped')
        await startRunner(checkout)
        expect(status()).toBe('running')
      } finally {
        for (const runner of runners) runner.kill()
        rmSync(root, { recursive: true, force: true })
      }
    },
    30_000
  )

  test('the applet trusts the supervisor for the window and never activates outside a try', () => {
    const source = applet()
    // A running process is not a window: the bundle that handed its launch over is still exiting.
    expect(source).toContain('if supervisorState is "ready" then return true')
    expect(source).toContain('return supervisorState is "running" and my appRunning()')
    // A handoff starts the app, it does not focus what is there.
    expect(source).toContain('set handedOff to (my askSupervisor("--take-handoff") is "start")')
    expect(source).toContain('if not handedOff and my windowUp(supervisorState) then')
    // One activate, inside focusWindow's try, with a timeout, catching -600 and -609.
    expect(source.match(/to activate/g)).toHaveLength(1)
    const focus = source.slice(
      source.indexOf('on focusWindow()'),
      source.indexOf('end focusWindow')
    )
    expect(focus).toContain('tell application id windowId to activate')
    expect(focus).toContain('with timeout of 5 seconds')
    expect(focus).toContain('{-600, -609, -1712}')
    expect(focus.indexOf('try')).toBeLessThan(focus.indexOf('activate'))
  })

  test("the handoff's start request and window line are the ones the supervisor reads", () => {
    const { stateDir } = launcherPaths({ name: 'Adea (Dev)', home: '/Users/me' })
    expect(developerHandoffRequestPath('/Users/me')).toBe(join(stateDir, 'start-requested'))
    const script = supervisorScript({
      name: 'Adea (Dev)',
      checkout: '/x',
      command: ['true'],
      log: '/l',
      stateDir,
    })
    expect(script).toContain(`/${DEVELOPER_WINDOW_UP_LINE}/`)
    expect(script).toContain('handoff="$state/start-requested"')
  })

  test.if(hasZsh)(
    'the supervisor reports ready only once the shell said its window is up',
    async () => {
      const root = mkdtempSync(join(tmpdir(), 'adea-dev-launcher-'))
      try {
        const log = join(root, 'Adea (Dev).log')
        const gate = join(root, 'gate')
        const script = join(root, 'run-dev.sh')
        // The runner starts, waits for the gate, then logs the shell's window line and stays up.
        const run = `echo 'desktop live: starting the Vite dev server…'; while [ ! -f '${gate}' ]; do sleep 0.1; done; echo '${DEVELOPER_WINDOW_UP_LINE}' >&2; exec sleep 30`
        writeFileSync(
          script,
          supervisorScript({
            name: 'Adea (Dev)',
            checkout: root,
            command: ['sh', '-c', run],
            log,
            stateDir: join(root, 'state'),
          })
        )
        const status = () =>
          spawnSync('zsh', [script, '--status'], { encoding: 'utf8' }).stdout.trim()
        expect(status()).toBe('stopped')
        const supervisor = Bun.spawn(['zsh', script], { stdout: 'ignore', stderr: 'ignore' })
        for (let i = 0; i < 100 && status() !== 'starting'; i++) await Bun.sleep(50)
        // Supervised and its process may well be up, but no window yet.
        expect(status()).toBe('starting')
        writeFileSync(gate, '')
        for (let i = 0; i < 100 && status() !== 'ready'; i++) await Bun.sleep(50)
        expect(status()).toBe('ready')
        spawnSync('zsh', [script, '--stop'])
        expect(await supervisor.exited).toBe(0)
        expect(status()).toBe('stopped')

        // A window line from before the latest start does not count for this one.
        writeFileSync(
          log,
          `launcher: starting\n${DEVELOPER_WINDOW_UP_LINE}\nlauncher: the app exited (134); starting it again in 2s\n`
        )
        writeFileSync(join(root, 'state', 'supervisor.pid'), `${process.pid}\n`)
        expect(status()).toBe('starting')
        rmSync(join(root, 'state', 'supervisor.pid'))
      } finally {
        rmSync(root, { recursive: true, force: true })
      }
    },
    30_000
  )

  test.if(hasZsh)('a start request is taken once, and only while it is fresh', () => {
    const root = mkdtempSync(join(tmpdir(), 'adea-dev-launcher-'))
    try {
      const stateDir = join(root, 'state')
      const script = join(root, 'run-dev.sh')
      writeFileSync(
        script,
        supervisorScript({
          name: 'Adea (Dev)',
          checkout: root,
          command: ['true'],
          log: join(root, 'Adea (Dev).log'),
          stateDir,
        })
      )
      const take = () =>
        spawnSync('zsh', [script, '--take-handoff'], { encoding: 'utf8' }).stdout.trim()
      mkdirSync(stateDir, { recursive: true })
      const request = join(stateDir, 'start-requested')
      expect(take()).toBe('')
      writeFileSync(request, '')
      expect(take()).toBe('start')
      expect(existsSync(request)).toBe(false)
      expect(take()).toBe('')
      // A request left by a launch long ago is not this launch's.
      writeFileSync(request, '')
      spawnSync('touch', ['-t', '202001010000', request])
      expect(take()).toBe('')
      expect(existsSync(request)).toBe(false)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test.if(hasZsh)(
    'a second start finds the running supervisor, and --stop stops it and its runner',
    async () => {
      const root = mkdtempSync(join(tmpdir(), 'adea-dev-launcher-'))
      try {
        const log = join(root, 'Adea (Dev).log')
        const stateDir = join(root, 'state')
        const marker = join(root, 'runner-pid')
        const script = join(root, 'run-dev.sh')
        writeFileSync(
          script,
          supervisorScript({
            name: 'Adea (Dev)',
            checkout: root,
            command: ['sh', '-c', `echo $$ > '${marker}'; exec sleep 30`],
            log,
            stateDir,
          })
        )
        const supervisor = Bun.spawn(['zsh', script], { stdout: 'ignore', stderr: 'ignore' })
        for (let i = 0; i < 100 && !existsSync(marker); i++) await Bun.sleep(50)
        const status = () =>
          spawnSync('zsh', [script, '--status'], { encoding: 'utf8' }).stdout.trim()
        expect(status()).toBe('starting')
        // A second start while it runs returns at once and starts nothing.
        expect(spawnSync('zsh', [script], { encoding: 'utf8', timeout: 5_000 }).status).toBe(0)

        const runner = Number(readFileSync(marker, 'utf8').trim())
        spawnSync('zsh', [script, '--stop'])
        expect(await supervisor.exited).toBe(0)
        expect(status()).toBe('stopped')
        expect(() => process.kill(runner, 0)).toThrow()
      } finally {
        rmSync(root, { recursive: true, force: true })
      }
    },
    30_000
  )
})
