// One-click harness install: the command each catalog entry runs, the installer's yes/no answers in
// a pseudo-terminal, and the install state a caller reads until discovery finds the harness.
import { describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { harnessCatalogEntry } from '../../../packages/types/src/harness-catalog'
import {
  createHarnessInstaller,
  harnessInstallCommand,
  runInstallerCommand,
  type InstalledHarness,
} from '../shell/src/dev-runtime/harness/install'

const SCOPE = {
  accountId: '00000000-0000-4000-8000-000000000001',
  workspaceId: '00000000-0000-4000-8000-000000000002',
  runtimeNodeId: '00000000-0000-4000-8000-000000000003',
}

const install = (id: string) => harnessCatalogEntry(id)!.install!

describe('harness install commands', () => {
  test('a POSIX script installer hands the official URL to its shell', () => {
    const pi = harnessInstallCommand(install('pi'), 'darwin')!
    expect(pi.argv.slice(0, 2)).toEqual(['/bin/sh', '-c'])
    expect(pi.argv[2]).toContain("curl -fsSL 'https://pi.dev/install.sh'")
    expect(pi.argv[2]).toEndWith('| sh')
    expect(pi.env).toEqual({})
    const claude = harnessInstallCommand(install('claude-code'), 'linux')!.argv[2]
    expect(claude).toContain("curl -fsSL 'https://claude.ai/install.sh'")
    expect(claude).toEndWith('| bash')
  })

  test('documented unattended flags and environment go with the script', () => {
    const hermes = harnessInstallCommand(install('hermes'), 'linux')!.argv[2]
    expect(hermes).toContain(
      "curl -fsSL 'https://raw.githubusercontent.com/NousResearch/hermes-agent/main/scripts/install.sh'"
    )
    expect(hermes).toEndWith("| bash -s -- '--skip-setup'")
    expect(harnessInstallCommand(install('goose'), 'darwin')!.env).toEqual({ CONFIGURE: 'false' })
  })

  test('Windows runs the PowerShell installer, or nothing when the project has none', () => {
    expect(harnessInstallCommand(install('codex'), 'win32')!.argv).toEqual([
      'powershell',
      '-NoProfile',
      '-ExecutionPolicy',
      'Bypass',
      '-Command',
      'irm https://chatgpt.com/codex/install.ps1 | iex',
    ])
    expect(harnessInstallCommand(install('opencode'), 'win32')).toBeUndefined()
  })

  test('an npm harness installs its latest package with npm', () => {
    expect(harnessInstallCommand(install('gemini'), 'linux')!.argv).toEqual([
      'npm',
      'install',
      '-g',
      '@google/gemini-cli@latest',
    ])
    expect(harnessInstallCommand(install('gemini'), 'win32')!.argv[0]).toBe('npm.cmd')
  })
})

describe.skipIf(process.platform === 'win32')('installer run', () => {
  const script = (body: string) => {
    const dir = mkdtempSync(join(tmpdir(), 'adea-installer-'))
    const file = join(dir, 'install.sh')
    writeFileSync(file, body, { mode: 0o755 })
    return { argv: ['/bin/sh', file], env: {}, cleanup: () => rmSync(dir, { recursive: true }) }
  }
  const options = { name: 'Pi', npm: false, platform: process.platform }

  test('answers yes to each question the installer asks in its terminal', async () => {
    const run = script(
      [
        '[ -t 0 ] || exit 9',
        'printf "Install Node.js now? [Y/n] "; read a; [ "$a" = y ] || exit 3',
        'printf "Continue? (y/N) "; read b; [ "$b" = y ] || exit 4',
        'exit 0',
      ].join('\n')
    )
    try {
      await runInstallerCommand(run, options)
    } finally {
      run.cleanup()
    }
  })

  test('a non-zero exit is a typed failure carrying the code', async () => {
    const run = script('exit 7')
    try {
      await expect(runInstallerCommand(run, options)).rejects.toMatchObject({
        code: 'unavailable',
        message: 'the Pi installer exited with 7',
      })
    } finally {
      run.cleanup()
    }
  })

  test('an npm harness without npm says so in plain words', async () => {
    const run = script('exit 127')
    try {
      await expect(
        runInstallerCommand(run, { ...options, name: 'Gemini CLI', npm: true })
      ).rejects.toMatchObject({
        code: 'capability_unavailable',
        message: 'Gemini CLI installs with npm, and npm was not found. Install Node.js first.',
      })
    } finally {
      run.cleanup()
    }
  })

  test('npm without write access to its global folder says so, not Try again', async () => {
    const run = script('exit 243')
    try {
      await expect(
        runInstallerCommand(run, { ...options, name: 'Gemini CLI', npm: true })
      ).rejects.toMatchObject({
        code: 'capability_unavailable',
        message: 'Gemini CLI installs with npm, and npm can’t write to its global folder.',
      })
    } finally {
      run.cleanup()
    }
  })

  test('a download that fails is a failed install, never a finished one', async () => {
    // Nothing listens on port 1: what an offline computer gives curl.
    const command = harnessInstallCommand(
      { kind: 'script', url: 'http://127.0.0.1:1/install.sh', shell: 'sh' },
      process.platform
    )!
    await expect(runInstallerCommand(command, options)).rejects.toMatchObject({
      code: 'remote_unavailable',
      retryable: true,
    })
  })

  test('the downloaded script runs in its shell with its flags', async () => {
    const run = script(`[ "$1" = --quiet ] || exit 5\nprintf 'a\\nb' | grep -q b`)
    try {
      const command = harnessInstallCommand(
        { kind: 'script', url: `file://${run.argv[1]}`, shell: 'sh', args: ['--quiet'] },
        process.platform
      )!
      await runInstallerCommand(command, options)
    } finally {
      run.cleanup()
    }
  })

  test('an installer past its deadline is stopped and reported as a timeout', async () => {
    const run = script('sleep 5')
    try {
      await expect(runInstallerCommand(run, { ...options, timeoutMs: 100 })).rejects.toMatchObject({
        code: 'timeout',
      })
    } finally {
      run.cleanup()
    }
  })
})

describe('harness installer state', () => {
  function rig(options: { run?: (id: string) => Promise<void>; findAfterRun?: boolean } = {}) {
    const found = new Map<string, InstalledHarness>()
    const runs: string[] = []
    const settled: string[] = []
    let rescans = 0
    const installer = createHarnessInstaller({
      scope: SCOPE,
      platform: 'darwin',
      now: () => Date.parse('2026-11-18T00:00:00Z'),
      run: async (id) => {
        runs.push(id)
        await options.run?.(id)
      },
      rescan: async () => {
        rescans += 1
        if (options.findAfterRun !== false)
          for (const id of runs) found.set(id, { installationId: `inst-${id}`, version: '1.0.0' })
      },
      installed: (id) => found.get(id),
      onSettled: (status) => settled.push(`${status.harnessId}:${status.state}`),
    })
    return { installer, runs, settled, found, rescans: () => rescans }
  }

  test('an install answers installing at once and is ready once discovery finds it', async () => {
    const { installer, runs, settled, rescans } = rig()
    expect(installer.status('pi').state).toBe('absent')
    expect(installer.install('pi').state).toBe('installing')
    // A second press while it runs starts nothing new.
    expect(installer.install('pi').state).toBe('installing')
    await installer.settled()
    expect(runs).toEqual(['pi'])
    expect(rescans()).toBe(1)
    expect(installer.status('pi')).toMatchObject({
      state: 'ready',
      installationId: 'inst-pi',
      version: '1.0.0',
    })
    expect(settled).toEqual(['pi:ready'])
    // Installed already: nothing runs.
    expect(installer.install('pi').state).toBe('ready')
    expect(runs).toEqual(['pi'])
  })

  test('a failed installer is a failed status, and the next install tries again', async () => {
    let fail = true
    const { installer, runs } = rig({
      run: async () => {
        if (fail) throw { code: 'unavailable', retryable: true, message: 'exited with 1' }
      },
    })
    installer.install('codex')
    await installer.settled()
    expect(installer.status('codex')).toMatchObject({
      state: 'failed',
      lastErrorCode: 'unavailable',
      lastError: 'exited with 1',
    })
    fail = false
    expect(installer.install('codex').state).toBe('installing')
    await installer.settled()
    expect(installer.status('codex').state).toBe('ready')
    expect(runs).toEqual(['codex', 'codex'])
  })

  test('a runner that throws at once still settles the install', async () => {
    const installer = createHarnessInstaller({
      scope: SCOPE,
      platform: 'darwin',
      run: () => {
        throw new Error('boom')
      },
      rescan: async () => undefined,
      installed: () => undefined,
    })
    installer.install('pi')
    await installer.settled()
    expect(installer.status('pi')).toMatchObject({ state: 'failed', lastErrorCode: 'unavailable' })
  })

  test('an install discovery cannot find afterwards is not_found, not ready', async () => {
    const { installer } = rig({ findAfterRun: false })
    installer.install('kiro')
    await installer.settled()
    expect(installer.status('kiro')).toMatchObject({
      state: 'failed',
      lastErrorCode: 'not_found',
      lastError: 'Kiro installed, but ADEA could not find it on this device',
    })
  })

  test('a harness with no unattended installer here, or none at all, is refused', () => {
    const windows = createHarnessInstaller({
      scope: SCOPE,
      platform: 'win32',
      run: async () => undefined,
      rescan: async () => undefined,
      installed: () => undefined,
    })
    expect(() => windows.install('opencode')).toThrow(
      expect.objectContaining({ code: 'capability_unavailable' })
    )
    expect(windows.install('pi').state).toBe('installing')
    expect(() => windows.install('not-a-harness')).toThrow(
      expect.objectContaining({ code: 'capability_unavailable' })
    )
  })
})
