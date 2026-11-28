import { describe, expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  appleScriptString,
  appletSource,
  isLauncherProcess,
  launcherPaths,
  shellQuote,
  supervisorScript,
} from '../scripts/live-launcher.mjs'

const hasZsh = spawnSync('zsh', ['-c', 'true']).status === 0

describe('developer app launcher', () => {
  test('the applet shows progress until the window is up and focuses a running one', () => {
    const source = appletSource({
      name: 'Adea (Dev)',
      windowIdentifier: 'dev.adea.desktop.live',
      log: '/Users/me/Library/Logs/Adea (Dev).log',
    })
    expect(source).toContain('property windowId : "dev.adea.desktop.live"')
    // A click while the window is up only brings it forward.
    expect(source.indexOf('tell application id windowId to activate')).toBeLessThan(
      source.indexOf('--status')
    )
    expect(source).toContain('set progress description to "Starting " & "Adea (Dev)"')
    expect(source).toContain('/usr/bin/nohup /bin/zsh -l')
    // Stop in the progress window stops what was starting.
    expect(source).toContain('on error number -128')
    expect(source).toContain('my ask("--stop")')
    expect(source).not.toContain('LSUIElement')
    // A supervisor still starting is not one that failed.
    expect(source).toContain('(seenRunning or waited > 30)')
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
        expect(status()).toBe('running')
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
