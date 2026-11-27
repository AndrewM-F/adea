import { describe, expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

type Step = string | { run?: { name?: string; command?: string } }
const config = Bun.YAML.parse(
  readFileSync(resolve(import.meta.dir, '../.circleci/config.yml'), 'utf8')
) as {
  commands: Record<string, { steps: Step[] }>
  jobs: Record<string, { steps: Step[] }>
}
const setup =
  config.commands['release-tools']!.steps.filter(
    (step): step is Exclude<Step, string> => typeof step !== 'string'
  ).find((step) => step.run?.name === 'Ensure macOS payload inspection has zstd')?.run?.command ??
  ''

function executable(path: string, body: string) {
  writeFileSync(path, '#!/bin/bash\nset -euo pipefail\n' + body + '\n')
  chmodSync(path, 0o755)
}

function fixture(
  check: (context: {
    bin: string
    envFile: string
    brewLog: string
    zstdLog: string
    run: (extra?: Record<string, string>, command?: string) => ReturnType<typeof spawnSync>
  }) => void
) {
  const root = mkdtempSync(join(tmpdir(), 'adea-zstd-tools-'))
  const bin = join(root, 'bin')
  const prefix = join(root, 'zstd prefix')
  const envFile = join(root, 'bash-env')
  const brewLog = join(root, 'brew.log')
  const zstdLog = join(root, 'zstd.log')
  const zstdFixture = join(root, 'zstd-fixture')
  try {
    mkdirSync(bin)
    writeFileSync(envFile, '')
    executable(join(bin, 'uname'), 'printf "%s\\n" "$FIXTURE_OS"')
    executable(zstdFixture, 'printf "%s\\n" "$*" >> "$ZSTD_LOG"\nexit "$ZSTD_FAIL"')
    executable(
      join(bin, 'brew'),
      [
        'printf "%s\\n" "$*" >> "$BREW_LOG"',
        'case "$*" in',
        '  "install zstd")',
        '    [ "$BREW_FAIL" = 0 ] || exit "$BREW_FAIL"',
        '    [ "$HOMEBREW_NO_AUTO_UPDATE" = 1 ]',
        '    [ "$HOMEBREW_NO_INSTALL_CLEANUP" = 1 ]',
        '    /bin/mkdir -p "$ZSTD_PREFIX/bin"',
        '    /bin/cp "$ZSTD_FIXTURE" "$ZSTD_PREFIX/bin/zstd"',
        '    ;;',
        '  "--prefix zstd") printf "%s\\n" "$ZSTD_PREFIX" ;;',
        '  *) exit 64 ;;',
        'esac',
      ].join('\n')
    )
    const run = (extra: Record<string, string> = {}, command = setup) =>
      spawnSync('/bin/bash', ['-c', command], {
        encoding: 'utf8',
        env: {
          PATH: bin,
          BASH_ENV: envFile,
          FIXTURE_OS: 'Darwin',
          BREW_LOG: brewLog,
          BREW_FAIL: '0',
          ZSTD_LOG: zstdLog,
          ZSTD_FAIL: '0',
          ZSTD_PREFIX: prefix,
          ZSTD_FIXTURE: zstdFixture,
          ...extra,
        },
      })
    check({ bin, envFile, brewLog, zstdLog, run })
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

describe('macOS release payload tooling', () => {
  test('provisions zstd before the daily build and inspection', () => {
    expect(setup).toContain('command -v zstd')
    expect(setup).toContain('zstd --version')
    expect(spawnSync('/bin/bash', ['-n'], { input: setup }).status).toBe(0)
    // The macOS daily runs on the shared self-hosted Mac (adea-ai/macos), where zstd is a host
    // prerequisite: macos-release-tools finds it and fails closed, and never runs brew install.
    const mac =
      config.commands['macos-release-tools']!.steps.filter(
        (step): step is Exclude<Step, string> => typeof step !== 'string'
      ).find((step) => step.run?.command?.includes('zstd'))?.run?.command ?? ''
    expect(mac).toContain('command -v zstd')
    expect(mac).toContain('"$zstd_bin" --version')
    expect(mac).toContain('host prerequisite missing: zstd')
    // brew appears only in comments and in the message that names the fix, never as a command.
    const brew = mac.split('\n').filter((line) => /\bbrew\b/.test(line))
    expect(brew.filter((line) => !/^\s*#/.test(line) && !line.includes('echo "host'))).toEqual([])
    expect(spawnSync('/bin/bash', ['-n'], { input: mac }).status).toBe(0)
    const steps = config.jobs['desktop-daily-macos']!.steps
    const tools = steps.indexOf('macos-release-tools')
    const release = steps.findIndex(
      (step) =>
        typeof step !== 'string' && step.run?.command === 'bash scripts/desktop-release.sh daily'
    )
    expect(tools).toBeGreaterThanOrEqual(0)
    expect(release).toBeGreaterThan(tools)
  })

  test('keeps an existing working zstd without installing or changing PATH', () => {
    fixture(({ bin, envFile, brewLog, zstdLog, run }) => {
      executable(join(bin, 'zstd'), 'printf "%s\\n" "$*" >> "$ZSTD_LOG"\nexit "$ZSTD_FAIL"')
      expect(run().status).toBe(0)
      expect(existsSync(brewLog)).toBe(false)
      expect(readFileSync(zstdLog, 'utf8')).toBe('--version\n')
      expect(readFileSync(envFile, 'utf8')).toBe('')
    })
  })

  test('installs missing zstd and persists its quoted prefix for later steps', () => {
    fixture(({ envFile, brewLog, zstdLog, run }) => {
      expect(run().status).toBe(0)
      expect(readFileSync(brewLog, 'utf8')).toBe('install zstd\n--prefix zstd\n')
      expect(readFileSync(envFile, 'utf8')).toContain('zstd\\ prefix/bin')
      expect(run({}, 'zstd --version').status).toBe(0)
      expect(readFileSync(zstdLog, 'utf8')).toBe('--version\n--version\n')
    })
  })

  test('fails closed when installation fails', () => {
    fixture(({ envFile, brewLog, zstdLog, run }) => {
      expect(run({ BREW_FAIL: '73' }).status).toBe(73)
      expect(readFileSync(brewLog, 'utf8')).toBe('install zstd\n')
      expect(existsSync(zstdLog)).toBe(false)
      expect(readFileSync(envFile, 'utf8')).toBe('')
    })
  })

  test('fails closed on a broken existing zstd rather than reinstalling', () => {
    fixture(({ bin, brewLog, run }) => {
      executable(join(bin, 'zstd'), 'exit "$ZSTD_FAIL"')
      expect(run({ ZSTD_FAIL: '42' }).status).toBe(42)
      expect(existsSync(brewLog)).toBe(false)
    })
  })

  test('leaves the existing Linux toolchain untouched', () => {
    fixture(({ envFile, brewLog, zstdLog, run }) => {
      expect(run({ FIXTURE_OS: 'Linux' }).status).toBe(0)
      expect(existsSync(brewLog)).toBe(false)
      expect(existsSync(zstdLog)).toBe(false)
      expect(readFileSync(envFile, 'utf8')).toBe('')
    })
  })
})
