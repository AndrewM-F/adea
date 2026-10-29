import { expect, test } from 'bun:test'
import {
  verifyInstallerEntries,
  extractInstaller,
  extractPreflightRuntime,
  verifyPayloadEntries,
  assertCiInstallerContext,
  assertWindowsShortcutQualificationContext,
  assertWindowsShortcutQualificationEvidence,
  readWindowsGuardedWorkerPid,
  validateNativeIdentity,
  embeddedArchiveMatches,
  isolatedInstallerEnv,
  boundedHash,
  runInstallerSmoke,
  run,
  archiveText,
  installerDelay,
  preflightWorkerGuard,
  prepareCiPreload,
  captureNativeOutput,
  captureSafeProcessOutput,
  readBoundedTrace,
  finalizeSmoke,
  macLaunchShim,
  validateMacLaunchRequest,
  windowsInstallerChildStatus,
  terminateWindowsInstallerTree,
  terminateWindowsGuardedWorker,
  terminateWindowsOwnedGuardedWorkerTree,
  cleanupWindowsShortcutProcesses,
  shouldLaunchWindowsShortcutQualificationRuntime,
  waitForWindowsChildClose,
} from './test-desktop-release-install.mjs'

test('Windows installer child snapshot retains only fixed states and is bounded', () => {
  const env = { SystemRoot: 'C:\\Windows' }
  const calls: unknown[] = []
  const invoke = (...args: unknown[]) => {
    calls.push(args)
    return 'present\n'
  }
  expect(windowsInstallerChildStatus(42, env, invoke as any)).toBe('present')
  const [path, args, options] = calls[0] as [
    string,
    string[],
    { timeout: number; maxBuffer: number },
  ]
  expect(path).toEndWith('WindowsPowerShell\\v1.0\\powershell.exe')
  expect(args.join(' ')).toContain('ParentProcessId = 42')
  expect(options.timeout).toBe(3000)
  expect(options.maxBuffer).toBe(1024)
  expect(windowsInstallerChildStatus(42, env, (() => 'secret-value') as any)).toBe('unavailable')
  expect(
    windowsInstallerChildStatus(42, env, (() => {
      throw new Error('secret')
    }) as any)
  ).toBe('unavailable')
  expect(windowsInstallerChildStatus(-1, env, invoke as any)).toBe('unavailable')
})

test('Windows installer snapshot does not forward a failed child stderr', () => {
  const script = `import { execFileSync } from 'node:child_process';
    import { windowsInstallerChildStatus } from ${JSON.stringify(new URL('./test-desktop-release-install.mjs', import.meta.url).href)};
    const invoke = (_path, _args, options) => execFileSync(process.execPath, ['-e', "process.stderr.write('PRIVATE-CANARY'); process.exit(1)"], options);
    process.stdout.write(windowsInstallerChildStatus(42, { SystemRoot: 'C:\\\\Windows' }, invoke));`
  const result = Bun.spawnSync([process.execPath, '-e', script])
  expect(result.exitCode).toBe(0)
  expect(result.stdout.toString()).toBe('unavailable')
  expect(result.stderr.toString()).not.toContain('PRIVATE-CANARY')
})

const identity = {
  tag: 'v2026.10.26',
  sourceSha: 'a'.repeat(40),
  workflowSha: 'b'.repeat(40),
  runId: '123',
  runAttempt: 2,
}
test('Windows shortcut qualification is restricted to its exact non-publishing hosted push', () => {
  const env = {
    CI: 'true',
    GITHUB_ACTIONS: 'true',
    RUNNER_ENVIRONMENT: 'github-hosted',
    GITHUB_EVENT_NAME: 'push',
    GITHUB_REPOSITORY: 'adea-ai/adea',
    GITHUB_REF: 'refs/heads/fix/windows-shortcut-creation-20261027',
    PUBLISH_RELEASE: 'false',
  }
  expect(() =>
    assertWindowsShortcutQualificationContext(env, 'windows-x64', 'win32', 'x64')
  ).not.toThrow()
  for (const change of [
    { GITHUB_EVENT_NAME: 'pull_request' },
    { GITHUB_REPOSITORY: 'attacker/adea' },
    { GITHUB_REF: 'refs/heads/main' },
    { PUBLISH_RELEASE: 'true' },
  ]) {
    expect(() =>
      assertWindowsShortcutQualificationContext(
        { ...env, ...change },
        'windows-x64',
        'win32',
        'x64'
      )
    ).toThrow()
  }
  expect(() =>
    assertWindowsShortcutQualificationContext(env, 'linux-x64', 'linux', 'x64')
  ).toThrow()
})

test('shortcut qualification requires the installer completion markers and exact installed version', () => {
  const summary = {
    markers: [
      'windows integration: complete',
      'Installation completed successfully!',
      'Created Windows shortcut:',
    ],
    shortcutCount: 2,
  }
  expect(
    assertWindowsShortcutQualificationEvidence(summary, '0.0.0-dev.123', '0.0.0-dev.123')
  ).toEqual({ desktopShortcut: true, startMenuShortcut: true, shortcutCount: 2 })
  expect(() =>
    assertWindowsShortcutQualificationEvidence({ ...summary, shortcutCount: 1 }, 'v', 'v')
  ).toThrow('both Windows shortcut operations')
  expect(() =>
    assertWindowsShortcutQualificationEvidence(
      {
        ...summary,
        markers: summary.markers.filter((marker) => marker !== 'windows integration: complete'),
      },
      'v',
      'v'
    )
  ).toThrow('both Windows shortcut operations')
  expect(() =>
    assertWindowsShortcutQualificationEvidence(summary, '0.0.0', '0.0.0-dev.123')
  ).toThrow('version mismatch')
})

test('Windows qualification cleanup targets only the installer PID tree with a finite bound', () => {
  const calls: unknown[][] = []
  const invoke = (...args: unknown[]) => {
    calls.push(args)
    return Buffer.alloc(0)
  }
  expect(terminateWindowsInstallerTree(42, { SystemRoot: 'C:\\Windows' }, invoke as any)).toBe(true)
  const [path, args, options] = calls[0] as [
    string,
    string[],
    { timeout: number; maxBuffer: number; env: Record<string, string> },
  ]
  expect(path).toBe('C:\\Windows\\System32\\taskkill.exe')
  expect(args).toEqual(['/PID', '42', '/T', '/F'])
  expect(options.timeout).toBe(5000)
  expect(options.maxBuffer).toBe(1024)
  expect(options.env.SystemRoot).toBe('C:\\Windows')
  expect(terminateWindowsInstallerTree(0, { SystemRoot: 'C:\\Windows' }, invoke as any)).toBe(false)
  expect(terminateWindowsInstallerTree(42, {}, invoke as any)).toBe(false)
  expect(calls).toHaveLength(1)
  expect(
    terminateWindowsInstallerTree(42, { SystemRoot: 'C:\\Windows' }, (() => {
      throw new Error('private child output')
    }) as any)
  ).toBe(false)
})

test('Windows qualification does not claim cleanup from an exit code before child close', async () => {
  const { EventEmitter } = require('node:events')
  const closed = new EventEmitter() as EventEmitter & {
    exitCode: number | null
    signalCode: string | null
  }
  closed.exitCode = 0
  closed.signalCode = null
  const observed = waitForWindowsChildClose(closed, 100)
  setTimeout(() => {
    closed.emit('close')
  }, 5)
  expect(await observed).toBe(true)

  const stuck = new EventEmitter() as EventEmitter & {
    exitCode: number | null
    signalCode: string | null
  }
  // An exit code does not prove inherited stdio handles and the child tree closed.
  stuck.exitCode = 0
  stuck.signalCode = null
  expect(await waitForWindowsChildClose(stuck, 5)).toBe(false)
})

test('qualification retains the profile when installer close has not been observed', async () => {
  const child = { pid: 22, exitCode: 0, signalCode: null, once() {} }
  const result = await cleanupWindowsShortcutProcesses(
    { child: child as any, env: {}, nonce: 'a'.repeat(48) },
    { waitForClose: async () => false }
  )
  expect(result).toEqual({
    confirmed: false,
    installerTree: 'unconfirmed',
    guardedWorker: 'not-running',
  })
})

test('shortcut qualification starts one installed runtime only after complete bounded install evidence', () => {
  const exact = {
    childExitCode: 0,
    installed: true,
    completed: true,
    successful: true,
    shortcutCount: 2,
    workerStarted: false,
    runtimeStarted: false,
    elapsedMilliseconds: 5000,
  }
  expect(shouldLaunchWindowsShortcutQualificationRuntime(exact)).toBe(true)
  for (const patch of [
    { childExitCode: null },
    { installed: false },
    { completed: false },
    { successful: false },
    { shortcutCount: 1 },
    { workerStarted: true },
    { runtimeStarted: true },
    { elapsedMilliseconds: 4999 },
  ])
    expect(shouldLaunchWindowsShortcutQualificationRuntime({ ...exact, ...patch })).toBe(false)
})

test('guarded worker PID is bound to the random qualification nonce', () => {
  const nonce = 'a'.repeat(48)
  expect(readWindowsGuardedWorkerPid(`${nonce}\n1572\n`, nonce)).toBe(1572)
  for (const contents of [`${'b'.repeat(48)}\n1572\n`, `${nonce}\n0\n`, `${nonce}\n1.5\n`])
    expect(() => readWindowsGuardedWorkerPid(contents, nonce)).toThrow()
})

test('owned guarded worker cleanup uses the exact spawned PID and a bounded taskkill tree request', () => {
  const calls: unknown[][] = []
  const child = { pid: 1572, exitCode: null, signalCode: null }
  const invoke = (...args: unknown[]) => {
    calls.push(args)
    return ''
  }
  const env = { SystemRoot: 'C:\\Windows' }
  expect(terminateWindowsOwnedGuardedWorkerTree(child, 1572, env, invoke as any)).toBe('stopped')
  const [path, args, options] = calls[0] as [
    string,
    string[],
    { timeout: number; maxBuffer: number; env: Record<string, string> },
  ]
  expect(path).toBe('C:\\Windows\\System32\\taskkill.exe')
  expect(args).toEqual(['/PID', '1572', '/T', '/F'])
  expect(options.timeout).toBe(5000)
  expect(options.maxBuffer).toBe(1024)
  expect(terminateWindowsOwnedGuardedWorkerTree(child, 1573, env, invoke as any)).toBe(
    'owned-process-unavailable'
  )
  expect(
    terminateWindowsOwnedGuardedWorkerTree({ ...child, exitCode: 0 }, 1572, env, invoke as any)
  ).toBe('owned-process-unavailable')
  expect(
    terminateWindowsOwnedGuardedWorkerTree(child, 1572, env, (() => {
      throw Object.assign(new Error('taskkill timeout'), { code: 'ETIMEDOUT' })
    }) as any)
  ).toBe('taskkill-timeout')
})

test('qualification stops a nonce-bound owned worker without a PowerShell CIM lookup', async () => {
  const nonce = 'e'.repeat(48)
  const files = new Map([
    ['ack', `${nonce}\n`],
    ['pid', `${nonce}\n1572\n`],
  ])
  const nativeChild: any = {
    pid: 1572,
    exitCode: null,
    signalCode: null,
    kill: () => {
      throw new Error('taskkill tree already stopped the owned child')
    },
    once(event: string, listener: () => void) {
      if (event === 'close') this.onClose = listener
    },
    onClose: undefined,
  }
  const installerChild = { pid: 22, exitCode: 0, signalCode: null, once() {} }
  const killed: Array<[number, number]> = []
  const result = await cleanupWindowsShortcutProcesses(
    {
      child: installerChild as any,
      nativeChild,
      env: {
        ADEA_RELEASE_WORKER_ACK: 'ack',
        ADEA_RELEASE_WORKER_PID: 'pid',
      },
      nonce,
    },
    {
      exists: (path: string) => files.has(path),
      read: (path: string) => files.get(path),
      killOwnedGuardedWorkerTree: (child: any, pid: number) => {
        killed.push([child.pid, pid])
        child.exitCode = 0
        child.onClose?.()
        return 'stopped'
      },
      killGuardedWorker: () => {
        throw new Error('must use the owned process handle')
      },
      waitForClose: async (child: any) => {
        if (child === nativeChild) child.onClose?.()
        return true
      },
    }
  )
  expect(killed).toEqual([[1572, 1572]])
  expect(result).toEqual({
    confirmed: true,
    installerTree: 'already-exited',
    guardedWorker: 'stopped',
    nativeAppCleanup: 'stopped',
  })
})

test('qualification does not accept a timed-out owned process-tree termination', async () => {
  const nonce = 'f'.repeat(48)
  const files = new Map([
    ['ack', `${nonce}\n`],
    ['pid', `${nonce}\n1572\n`],
  ])
  const nativeChild = {
    pid: 1572,
    exitCode: null,
    signalCode: null,
    kill: () => true,
  }
  const result = await cleanupWindowsShortcutProcesses(
    {
      child: { pid: 22, exitCode: 0, signalCode: null, once() {} } as any,
      nativeChild: nativeChild as any,
      env: {
        ADEA_RELEASE_WORKER_ACK: 'ack',
        ADEA_RELEASE_WORKER_PID: 'pid',
      },
      nonce,
    },
    {
      exists: (path: string) => files.has(path),
      read: (path: string) => files.get(path),
      killOwnedGuardedWorkerTree: () => 'taskkill-timeout',
      waitForClose: async () => true,
    }
  )
  expect(result).toEqual({
    confirmed: false,
    installerTree: 'already-exited',
    guardedWorker: 'taskkill-timeout',
    nativeAppCleanup: 'stopped',
  })
})

test('guarded worker termination verifies the installed runtime and process identity before taskkill', () => {
  const calls: unknown[][] = []
  const env = {
    SystemRoot: 'C:\\Windows',
    ADEA_RELEASE_WORKER_EXECUTABLE: 'C:\\Temp\\Adea\\bun.exe',
  }
  const invoke = (...args: unknown[]) => {
    calls.push(args)
    return 'stopped'
  }
  expect(terminateWindowsGuardedWorker(1572, env, invoke as any)).toBe('stopped')
  const [path, args, options] = calls[0] as [
    string,
    string[],
    { timeout: number; maxBuffer: number; env: Record<string, string> },
  ]
  expect(path).toBe('C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe')
  expect(args.slice(0, 3)).toEqual(['-NoProfile', '-NonInteractive', '-Command'])
  expect(args[3]).toContain('[Diagnostics.Process]::GetProcessById($targetId)')
  expect(args[3]).toContain('$worker.MainModule.FileName')
  expect(args[3]).not.toContain('Get-CimInstance Win32_Process')
  expect(args[3]).toContain('$worker.WaitForExit(5000)')
  expect(args[3].match(/GetProcessById\(\$targetId\)/g)).toHaveLength(1)
  expect(args[3]).toContain("[IO.Path]::Combine($env:SystemRoot, 'System32\\taskkill.exe')")
  expect(args[3]).not.toContain('Join-Path $env:SystemRoot')
  expect(args[3]).toContain('taskkill.exe')
  expect(args[3]).toContain("[Console]::Write('result:timeout;')")
  expect(args[3]).not.toContain('Start-Sleep')
  expect(args[3]).toContain("[Console]::Write('result:process-query-failed;')")
  for (const phase of [
    'identity-query',
    'identity-verified',
    'taskkill-resolve',
    'taskkill-start',
    'taskkill-done',
    'exit-wait',
    'exit-wait-complete',
  ])
    expect(args[3]).toContain(`Write-CleanupPhase '${phase}'`)
  expect(options.timeout).toBe(15_000)
  expect(options.maxBuffer).toBe(1024)
  expect(options.env.ADEA_RELEASE_WORKER_PID_TO_STOP).toBe('1572')
  expect(terminateWindowsGuardedWorker(0, env, invoke as any)).toBe('configuration-unavailable')
  expect(terminateWindowsGuardedWorker(1572, { ...env, SystemRoot: '' }, invoke as any)).toBe(
    'configuration-unavailable'
  )
  expect(
    terminateWindowsGuardedWorker(1572, env, (() => {
      throw Object.assign(new Error('missing PowerShell'), { code: 'ENOENT' })
    }) as any)
  ).toBe('powershell-not-found')
  expect(
    terminateWindowsGuardedWorker(1572, env, (() => {
      throw Object.assign(new Error('PowerShell exited'), { status: 1 })
    }) as any)
  ).toBe('powershell-exit-failed:startup')
  expect(
    terminateWindowsGuardedWorker(1572, env, (() => {
      throw Object.assign(new Error('PowerShell timed out'), {
        code: 'ETIMEDOUT',
        stdout: Buffer.from('phase:exit-wait;C:\\private\\path\\sentinel'),
      })
    }) as any)
  ).toBe('powershell-timeout:exit-wait')
})

test('qualification cleans the guarded worker after the installer already exited', async () => {
  const nonce = 'c'.repeat(48)
  const files = new Map([
    ['ack', `${nonce}\n`],
    ['pid', `${nonce}\n1572\n`],
  ])
  const child = {
    pid: 22,
    exitCode: 0,
    signalCode: null,
    once() {},
  }
  const killed: number[] = []
  const result = await cleanupWindowsShortcutProcesses(
    {
      child: child as any,
      env: {
        ADEA_RELEASE_WORKER_ACK: 'ack',
        ADEA_RELEASE_WORKER_PID: 'pid',
      },
      nonce,
    },
    {
      exists: (path: string) => files.has(path),
      read: (path: string) => files.get(path)!,
      killInstallerTree: () => {
        throw new Error('should not target the exited installer PID')
      },
      killGuardedWorker: (pid: number) => {
        killed.push(pid)
        return 'stopped'
      },
      waitForClose: async () => true,
    }
  )
  expect(result).toEqual({
    confirmed: true,
    installerTree: 'already-exited',
    guardedWorker: 'stopped',
  })
  expect(killed).toEqual([1572])
})

test('qualification refuses cleanup when the guarded worker identity is incomplete', async () => {
  const nonce = 'd'.repeat(48)
  const child = { pid: 22, exitCode: 0, signalCode: null, once() {} }
  const result = await cleanupWindowsShortcutProcesses(
    {
      child: child as any,
      env: { ADEA_RELEASE_WORKER_ACK: 'ack', ADEA_RELEASE_WORKER_PID: 'pid' },
      nonce,
    },
    {
      exists: (path: string) => path === 'ack',
      read: () => `${nonce}\n`,
      killGuardedWorker: () => 'stopped',
      waitForClose: async () => true,
    }
  )
  expect(result).toEqual({
    confirmed: false,
    installerTree: 'already-exited',
    guardedWorker: 'pid-missing',
  })
})

test('qualification never treats a PowerShell timeout as confirmed worker cleanup', async () => {
  const nonce = 'f'.repeat(48)
  const files = new Map([
    ['ack', `${nonce}\n`],
    ['pid', `${nonce}\n1572\n`],
  ])
  const result = await cleanupWindowsShortcutProcesses(
    {
      child: { pid: 22, exitCode: 0, signalCode: null, once() {} } as any,
      env: { ADEA_RELEASE_WORKER_ACK: 'ack', ADEA_RELEASE_WORKER_PID: 'pid' },
      nonce,
    },
    {
      exists: (path: string) => files.has(path),
      read: (path: string) => files.get(path)!,
      killGuardedWorker: () => 'powershell-timeout:exit-wait',
      waitForClose: async () => true,
    }
  )
  expect(result).toEqual({
    confirmed: false,
    installerTree: 'already-exited',
    guardedWorker: 'powershell-timeout:exit-wait',
  })
})

test('qualification waits for the exact runtime child after stopping the guarded worker', async () => {
  let killCalls = 0
  const nativeChild = {
    exitCode: null,
    signalCode: null,
    kill: () => {
      killCalls++
      return true
    },
  }
  const result = await cleanupWindowsShortcutProcesses(
    {
      child: { pid: 22, exitCode: 0, signalCode: null, once() {} } as any,
      nativeChild: nativeChild as any,
      env: {},
      nonce: '1'.repeat(48),
    },
    { waitForClose: async () => true }
  )
  expect(result).toEqual({
    confirmed: true,
    installerTree: 'already-exited',
    guardedWorker: 'not-running',
    nativeAppCleanup: 'stopped',
  })
  expect(killCalls).toBe(1)
})

test('qualification handles an installer-exit race without treating it as cleanup failure', async () => {
  const child = { pid: 22, exitCode: null, signalCode: null, once() {} }
  const result = await cleanupWindowsShortcutProcesses(
    { child: child as any, env: {}, nonce: 'e'.repeat(48) },
    {
      killInstallerTree: () => false,
      killGuardedWorker: () => 'not-needed',
      waitForClose: async () => true,
    }
  )
  expect(result).toEqual({
    confirmed: true,
    installerTree: 'already-exited',
    guardedWorker: 'not-running',
  })
})

test('Windows qualification workflow is branch-scoped, cache-disabled and read-only', () => {
  const { readFileSync } = require('node:fs')
  const workflow = readFileSync(
    new URL('../.github/workflows/windows-shortcut-qualification.yml', import.meta.url),
    'utf8'
  )
  expect(workflow).toContain('branches: [fix/windows-shortcut-creation-20261027]')
  expect(workflow).toContain("github.repository == 'adea-ai/adea'")
  expect(workflow).toContain("github.ref == 'refs/heads/fix/windows-shortcut-creation-20261027'")
  expect(workflow).toContain('cache-mode: none')
  expect(workflow).toContain('contents: read')
  expect(workflow).toContain('no-cache: true')
  expect(workflow).toContain("PUBLISH_RELEASE: 'false'")
  // The release build (apps/desktop build:release) and staging, not a copy of them.
  expect(workflow).toContain('bun run build:release')
  expect(workflow).toContain('bun run release:stage-build windows-x64')
  expect(workflow).toContain('scripts/test-desktop-release-install.mjs')
  expect(workflow).not.toContain('workflow_dispatch:')
  expect(workflow).not.toContain('pull_request:')
  expect(workflow).not.toContain('actions/cache')
  expect(workflow).not.toMatch(/\$\{\{\s*secrets\./)
})

test('native execution guard rejects local, self-hosted, wrong-platform and missing identity contexts', () => {
  expect(() => assertCiInstallerContext({}, 'linux-x64', 'linux', 'x64')).toThrow()
  expect(() =>
    assertCiInstallerContext(
      { CI: 'true', GITHUB_ACTIONS: 'true', RUNNER_ENVIRONMENT: 'self-hosted' },
      'linux-x64',
      'linux',
      'x64'
    )
  ).toThrow()
  const ci = { CI: 'true', GITHUB_ACTIONS: 'true', RUNNER_ENVIRONMENT: 'github-hosted' }
  expect(() => assertCiInstallerContext(ci, 'windows-x64', 'darwin', 'arm64')).toThrow()
  expect(() => assertCiInstallerContext(ci, 'linux-x64', 'linux', 'x64')).not.toThrow()
  expect(() => validateNativeIdentity({ ...identity, runAttempt: undefined })).toThrow()
  expect(() => validateNativeIdentity({ ...identity, workflowSha: '' })).toThrow()
  expect(() => validateNativeIdentity(identity)).not.toThrow()
})
test('Windows installer requires its visible EXE and adjacent hidden metadata/payload', () => {
  expect(() => verifyInstallerEntries('windows-x64', ['Adea-Setup.exe'])).toThrow()
  expect(() =>
    verifyInstallerEntries('windows-x64', [
      'Adea-Setup.exe',
      '.installer/Adea-Setup.metadata.json',
      '.installer/Adea-Setup.tar.zst',
    ])
  ).not.toThrow()
})
test('Linux installer requires its executable/readme and safe paths', () => {
  expect(() => verifyInstallerEntries('linux-x64', ['README.txt'])).toThrow()
  expect(() => verifyInstallerEntries('linux-x64', ['../installer', 'README.txt'])).toThrow()
  expect(() => verifyInstallerEntries('linux-x64', ['/installer', 'README.txt'])).toThrow()
  expect(() => verifyInstallerEntries('linux-x64', ['installer', 'README.txt'])).not.toThrow()
})

test('Windows ZIP inspection and extraction use system bsdtar, never PATH GNU tar', () => {
  const calls: [string, string[]][] = []
  const command = 'C:\\Windows\\System32\\tar.exe'
  const installer = 'D:\\runner temp\\Adea-Setup.zip'
  const incoming = 'D:\\runner temp\\incoming'
  extractInstaller(
    'windows-x64',
    installer,
    incoming,
    { SystemRoot: 'C:\\Windows' },
    (cmd, args) => {
      calls.push([cmd, args])
      expect(cmd).toBe(command)
      if (args[0] === '--version') return 'bsdtar 3.8.1 - libarchive 3.8.1'
      if (args[0] === '-tf')
        return 'Adea-Setup.exe\r\n.installer/Adea-Setup.metadata.json\r\n.installer/Adea-Setup.tar.zst\r\n'
      return ''
    }
  )
  expect(calls).toEqual([
    [command, ['--version']],
    [command, ['-tf', installer]],
    [command, ['-xf', installer, '-C', incoming]],
  ])
})

test('Windows ZIP errors and unsafe entries refuse before extraction without fallback', () => {
  for (const listing of ['../escape', '/escape', 'C:\\escape', '..\\escape', 'missing']) {
    const calls: string[] = []
    expect(() =>
      extractInstaller(
        'windows-x64',
        'fixture.zip',
        'incoming',
        { SystemRoot: 'C:\\Windows' },
        (_cmd, args) => {
          calls.push(args[0])
          if (args[0] === '--version') return 'bsdtar 3.8.1'
          return `Adea-Setup.exe\n.installer/Adea-Setup.metadata.json\n${listing}`
        }
      )
    ).toThrow()
    expect(calls).not.toContain('-xf')
  }
  expect(() =>
    extractInstaller('windows-x64', 'fixture.zip', 'incoming', {}, () => {
      throw new Error('must not run')
    })
  ).toThrow('Missing absolute Windows system directory')
  expect(() =>
    extractInstaller(
      'windows-x64',
      'fixture.zip',
      'incoming',
      { SystemRoot: 'C:\\Windows' },
      () => 'tar (GNU tar) 1.35'
    )
  ).toThrow('requires system bsdtar')
  expect(() =>
    extractInstaller(
      'windows-x64',
      'fixture.zip',
      'incoming',
      { SystemRoot: 'C:\\Windows' },
      (_cmd, args) => {
        if (args[0] === '--version') return 'bsdtar 3.8.1'
        throw new Error('malformed ZIP')
      }
    )
  ).toThrow('malformed ZIP')
})
test('payload-free or wrong-platform archives cannot qualify', () => {
  expect(() =>
    verifyPayloadEntries('linux-x64', ['Adea/Resources/app/client/index.html'])
  ).toThrow()
  expect(() => verifyPayloadEntries('windows-x64', ['Adea/bin/launcher', 'Adea/bin/bun'])).toThrow()
  const entries = [
    'Adea/bin/launcher',
    'Adea/bin/bun',
    'Adea/bin/libcef.so',
    'Adea/Resources/version.json',
    'Adea/Resources/main.js',
    'Adea/Resources/app/bun/index.js',
    'Adea/Resources/build.json',
    'Adea/Resources/app/client/index.html',
    'Adea/Resources/app/client/adea-desktop-target.json',
    'Adea/Resources/app/dev-runtime-sidecar/entry.js',
    'Adea/Resources/app/managed-pi/managed-pi-1.archive',
  ]
  expect(() => verifyPayloadEntries('linux-x64', entries)).not.toThrow()
  expect(() =>
    verifyPayloadEntries(
      'linux-x64',
      entries.filter((p) => !p.endsWith('app/bun/index.js'))
    )
  ).toThrow()
  expect(() =>
    verifyPayloadEntries(
      'linux-x64',
      entries.filter((path) => !path.endsWith('libcef.so'))
    )
  ).toThrow()
})
test('Linux embedded installer payload must be the exact published archive bytes', () => {
  const archive = Buffer.from('fixture archive bytes')
  const installer = Buffer.concat([
    Buffer.from('fixture ELF prefix ELECTROBUN_METADATA_V1{}ELECTROBUN_ARCHIVE_V1'),
    archive,
  ])
  expect(embeddedArchiveMatches(installer, archive)).toBe(true)
  expect(embeddedArchiveMatches(installer, Buffer.from('replaced archive'))).toBe(false)
  expect(embeddedArchiveMatches(Buffer.from('no payload'), archive)).toBe(false)
})

test('child environment excludes inherited credentials and hostile preload', () => {
  const env = isolatedInstallerEnv(
    {
      PATH: process.env.PATH,
      GH_TOKEN: 'sentinel-secret',
      BUN_OPTIONS: '--preload=hostile',
      ADEA_AUTH_TOKEN: 'sentinel-secret',
      DISPLAY: ':99',
    },
    '/tmp/isolated'
  )
  const child = require('node:child_process').spawnSync(
    process.execPath,
    ['-e', 'process.stdout.write(JSON.stringify(process.env))'],
    { env, encoding: 'utf8' }
  )
  expect(child.status).toBe(0)
  expect(child.stdout).not.toContain('sentinel-secret')
  expect(child.stdout).not.toContain('hostile')
  expect(JSON.parse(child.stdout).DISPLAY).toBe(':99')
})
test('Windows installer permits only the fixed local archive option, not inherited tar commands', () => {
  const before = process.env.ELECTROBUN_INSTALLER_UI_AUTOCLOSE
  const parent = {
    TAR_OPTIONS: '--to-command=untrusted',
    GH_TOKEN: 'secret',
    ELECTROBUN_INSTALLER_UI_AUTOCLOSE: '0',
  }
  const windows = isolatedInstallerEnv(parent, '/tmp/isolated', 'win32')
  expect(windows.TAR_OPTIONS).toBe('--force-local')
  expect(windows.ELECTROBUN_INSTALLER_UI_AUTOCLOSE).toBe('1')
  expect(windows.ELECTROBUN_BOOTSTRAP_TRACE).toBe('1')
  expect(parent.ELECTROBUN_INSTALLER_UI_AUTOCLOSE).toBe('0')
  expect(process.env.ELECTROBUN_INSTALLER_UI_AUTOCLOSE).toBe(before)
  expect(windows.GH_TOKEN).toBeUndefined()
  expect(JSON.stringify(windows)).not.toContain('untrusted')
  expect(isolatedInstallerEnv(parent, '/tmp/isolated', 'linux').TAR_OPTIONS).toBeUndefined()
  expect(
    isolatedInstallerEnv(parent, '/tmp/isolated', 'linux').ELECTROBUN_BOOTSTRAP_TRACE
  ).toBeUndefined()
  expect(
    isolatedInstallerEnv(parent, '/tmp/isolated', 'linux').ELECTROBUN_INSTALLER_UI_AUTOCLOSE
  ).toBeUndefined()
  expect(isolatedInstallerEnv(parent, '/tmp/isolated', 'darwin').TAR_OPTIONS).toBeUndefined()
})
test('bounded hash accepts members over one MiB and stops a hung extractor', () => {
  const crypto = require('node:crypto')
  const bytes = Buffer.alloc(2 * 1024 * 1024, 7)
  expect(
    boundedHash(process.execPath, ['-e', 'process.stdout.write(Buffer.alloc(2*1024*1024,7))'])
  ).toBe(crypto.createHash('sha256').update(bytes).digest('hex'))
  expect(
    boundedHash(
      process.execPath,
      ['-e', 'process.stdout.write(Buffer.alloc(2*1024*1024,7))'],
      5000,
      3 * 1024 * 1024
    )
  ).toBe(crypto.createHash('sha256').update(bytes).digest('hex'))
  expect(() =>
    boundedHash(
      process.execPath,
      ['-e', 'process.stdout.write(Buffer.alloc(2*1024*1024))'],
      5000,
      1024 * 1024
    )
  ).toThrow()
  expect(() => boundedHash(process.execPath, ['-e', 'setInterval(()=>{},1000)'], 100)).toThrow()
})

async function exerciseWindowsQualification(mode: 'shortcut' | 'full' | 'unconfirmed') {
  const shortcut = mode === 'shortcut'
  const {
    mkdtempSync,
    writeFileSync,
    readFileSync,
    mkdirSync,
    existsSync,
    readdirSync,
    rmSync,
  } = require('node:fs')
  const { join, dirname } = require('node:path')
  const { tmpdir } = require('node:os')
  const { createHash } = require('node:crypto')
  const { EventEmitter } = require('node:events')
  const { DEFAULT_CLOUD_ORIGIN } = require('../apps/desktop/scripts/cloud-config.mjs')
  const root = mkdtempSync(join(tmpdir(), 'adea-windows-qualification-fixture-'))
  const archive = join(root, `Adea-${identity.tag}-windows-x64.tar.zst`)
  const installer = join(root, `Adea-${identity.tag}-windows-x64-Setup.zip`)
  const output = join(root, 'receipt.json')
  const archiveBytes = Buffer.from('disposable Windows payload fixture')
  const pe = Buffer.alloc(4096)
  pe.write('MZ', 0)
  pe.writeUInt32LE(0x80, 60)
  pe.write('PE\0\0', 0x80)
  pe.writeUInt16LE(0x8664, 0x84)
  const runtimeBytes = Buffer.from(pe)
  runtimeBytes.write('runtime', 128)
  const mainBytes = Buffer.from('installed main fixture')
  const workerBytes = Buffer.from('installed worker fixture')
  const hash = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex')
  const payloadEntries = [
    'Adea/bin/launcher.exe',
    'Adea/bin/bun.exe',
    'Adea/lib/libcef.dll',
    'Adea/Resources/version.json',
    'Adea/Resources/main.js',
    'Adea/Resources/app/bun/index.js',
    'Adea/Resources/build.json',
    'Adea/Resources/app/client/index.html',
    'Adea/Resources/app/client/adea-desktop-target.json',
    'Adea/Resources/app/dev-runtime-sidecar/entry.js',
    'Adea/Resources/app/managed-pi/managed-pi-1.archive',
  ]
  const installerEntries = [
    'Adea-Setup.exe',
    '.installer/Adea-Setup.metadata.json',
    '.installer/Adea-Setup.tar.zst',
  ]
  const processEnv = {
    CI: 'true',
    GITHUB_ACTIONS: 'true',
    RUNNER_ENVIRONMENT: 'github-hosted',
    GITHUB_EVENT_NAME: 'push',
    GITHUB_REPOSITORY: 'adea-ai/adea',
    GITHUB_REF: 'refs/heads/fix/windows-shortcut-creation-20261027',
    PUBLISH_RELEASE: 'false',
    ADEA_WINDOWS_SHORTCUT_QUALIFICATION: shortcut ? 'true' : 'false',
    RELEASE_TAG: identity.tag,
    SOURCE_SHA: identity.sourceSha,
    WORKFLOW_SHA: identity.workflowSha,
    GITHUB_RUN_ID: identity.runId,
    GITHUB_RUN_ATTEMPT: '2',
    SystemRoot: 'C:\\Windows',
    PATH: process.env.PATH,
  }
  let clock = 0
  let runtimeStarts = 0
  let cleanupCalls = 0
  const child = (pid: number) => {
    const value: any = new EventEmitter()
    value.pid = pid
    value.exitCode = null
    value.signalCode = null
    value.stdout = new EventEmitter()
    value.stderr = new EventEmitter()
    value.kill = () => true
    return value
  }
  const adapters = {
    tempRoot: () => root,
    now: () => clock,
    delay: async (milliseconds: number) => {
      clock += milliseconds
    },
    prepareCiPreload: (incoming: string) => {
      const directory = join(incoming, '.adea-ci')
      mkdirSync(directory)
      writeFileSync(join(directory, 'desktop-renderer-preload.mjs'), 'fixture preload')
      return '--preload=fixture'
    },
    run: (command: string, args: string[], options?: { cwd?: string }) => {
      if (args[0] === '--zstd' && args[1] === '-tf') return payloadEntries.join('\n')
      if (args[0] === '--zstd' && args[1] === '-xf') {
        const runtimePath = join(options!.cwd!, args[5])
        mkdirSync(dirname(runtimePath), { recursive: true })
        writeFileSync(runtimePath, runtimeBytes)
        return ''
      }
      if (args[0] === '--version') return 'bsdtar 3.6.2'
      if (args[0] === '-tf') return installerEntries.join('\n')
      if (args[0] === '-xf') {
        const incoming = args[3]
        mkdirSync(join(incoming, '.installer'), { recursive: true })
        writeFileSync(join(incoming, 'Adea-Setup.exe'), pe)
        writeFileSync(join(incoming, '.installer/Adea-Setup.metadata.json'), '{}')
        writeFileSync(join(incoming, '.installer/Adea-Setup.tar.zst'), readFileSync(archive))
        return ''
      }
      throw new Error(`unexpected fixture command: ${command}`)
    },
    archiveText: (_path: string, entry: string) =>
      entry.endsWith('/version.json')
        ? JSON.stringify({ version: identity.tag.slice(1) })
        : entry.endsWith('/build.json')
          ? JSON.stringify({ mainProcess: 'bun' })
          : JSON.stringify({ mode: 'release', cloudOrigin: DEFAULT_CLOUD_ORIGIN }),
    boundedHash: (_command: string, args: string[]) => {
      const entry = args.at(-1)!
      if (entry.endsWith('/main.js')) return hash(mainBytes)
      if (entry.endsWith('/index.js')) return hash(workerBytes)
      if (entry.endsWith('/launcher.exe')) return hash(pe)
      if (entry.endsWith('/bun.exe')) return hash(runtimeBytes)
      throw new Error('unexpected fixture archive member')
    },
    preflightWorkerGuard: () => {},
    spawn: (file: string, _args: string[], options: any) => {
      if (file.endsWith('Adea-Setup.exe')) {
        const resources = join(options.env.LOCALAPPDATA, 'dev.adea.desktop/stable/app/Resources')
        mkdirSync(join(resources, 'app/client'), { recursive: true })
        mkdirSync(join(resources, 'app/bun'), { recursive: true })
        mkdirSync(join(resources, '../bin'), { recursive: true })
        writeFileSync(
          join(resources, 'version.json'),
          JSON.stringify({ version: identity.tag.slice(1) })
        )
        writeFileSync(join(resources, 'main.js'), mainBytes)
        writeFileSync(join(resources, 'build.json'), JSON.stringify({ mainProcess: 'bun' }))
        writeFileSync(join(resources, 'app/bun/index.js'), workerBytes)
        writeFileSync(join(resources, 'app/client/index.html'), '<html>fixture</html>')
        writeFileSync(join(resources, '../bin/launcher.exe'), pe)
        writeFileSync(join(resources, '../bin/bun.exe'), runtimeBytes)
        if (!shortcut) {
          // Full installation auto-launches a worker which outlives the installer.
          writeFileSync(
            options.env.ADEA_RELEASE_WORKER_ACK,
            options.env.ADEA_RELEASE_RENDERER_NONCE + '\n'
          )
          if (options.env.ADEA_RELEASE_WORKER_PID)
            writeFileSync(
              options.env.ADEA_RELEASE_WORKER_PID,
              `${options.env.ADEA_RELEASE_RENDERER_NONCE}\n31337\n`
            )
          writeFileSync(
            options.env.ADEA_RELEASE_RENDERER_OUTPUT,
            JSON.stringify({
              method: 'native-dom-raf-v1',
              guardInstalled: true,
              bootstrapDenied: true,
              offlineObserved: true,
              unexpectedActivity: false,
              origin: 'http://127.0.0.1:' + options.env.ADEA_SHELL_PORT,
              samples: 2,
              elapsedMs: 3100,
              visible: true,
              readyState: 'complete',
              width: 1280,
              height: 840,
              interactiveElements: 1,
              textLength: 10,
            })
          )
        }
        const installed = child(101)
        queueMicrotask(() => {
          installed.stderr.emit(
            'data',
            Buffer.from(
              [
                'Installation completed successfully!',
                'Created Windows shortcut: C:\\fixture\\desktop.lnk',
                'Created Windows shortcut: C:\\fixture\\start-menu.lnk',
                'windows integration: complete',
              ].join('\n') + '\n'
            )
          )
          installed.exitCode = 0
          installed.emit('close', 0, null)
        })
        return installed
      }
      if (file.endsWith('bun.exe')) {
        runtimeStarts++
        writeFileSync(
          options.env.ADEA_RELEASE_WORKER_ACK,
          options.env.ADEA_RELEASE_RENDERER_NONCE + '\n'
        )
        if (options.env.ADEA_RELEASE_WORKER_PID)
          writeFileSync(
            options.env.ADEA_RELEASE_WORKER_PID,
            `${options.env.ADEA_RELEASE_RENDERER_NONCE}\n31337\n`
          )
        writeFileSync(options.env.ADEA_RELEASE_TRACE, 'guard-installed\n')
        return child(31337)
      }
      throw new Error('unexpected fixture process')
    },
    fetch: async (url: string) =>
      url.endsWith('/adea-desktop-target.json')
        ? new Response(JSON.stringify({ mode: 'release', cloudOrigin: DEFAULT_CLOUD_ORIGIN }), {
            headers: { 'content-type': 'application/json' },
          })
        : new Response('<html>fixture</html>'),
    cleanupWindowsShortcutProcesses: async ({
      child: installerChild,
      nativeChild,
      env,
      nonce,
    }: any) => {
      cleanupCalls++
      expect(installerChild.exitCode).toBe(0)
      expect(nativeChild?.pid).toBe(shortcut ? 31337 : undefined)
      expect(readFileSync(env.ADEA_RELEASE_WORKER_ACK, 'utf8')).toBe(nonce + '\n')
      expect(readFileSync(env.ADEA_RELEASE_WORKER_PID, 'utf8')).toBe(nonce + '\n31337\n')
      expect(existsSync(env.ADEA_RELEASE_WORKER_PERMIT)).toBe(!shortcut)
      return {
        confirmed: mode !== 'unconfirmed',
        installerTree: 'already-exited',
        guardedWorker: 'stopped',
        nativeAppCleanup: 'stopped',
      }
    },
  }
  try {
    writeFileSync(archive, archiveBytes)
    writeFileSync(installer, 'fixture ZIP')
    const smoke = () =>
      runInstallerSmoke({
        argv: ['bun', 'test', 'windows-x64', installer, archive, output],
        processEnv,
        host: 'win32',
        arch: 'x64',
        adapters,
      })
    if (mode === 'unconfirmed') {
      await expect(smoke()).rejects.toThrow(
        'Could not confirm owned Windows installer process cleanup'
      )
      expect(cleanupCalls).toBe(1)
      expect(existsSync(output)).toBe(false)
      return
    }
    await smoke()
    const receipt = JSON.parse(readFileSync(output, 'utf8'))
    const log = readFileSync(output + '.log', 'utf8')
    if (!shortcut) {
      expect(receipt).toMatchObject({
        schema: 2,
        platform: 'windows-x64',
        installed: true,
        rendererReady: true,
      })
      expect(cleanupCalls).toBe(1)
      expect(runtimeStarts).toBe(0)
      expect(log).toContain('shortcutCleanup=confirmed')
      return
    }
    expect(receipt).toMatchObject({
      schema: 1,
      platform: 'windows-x64',
      installed: true,
      desktopShortcut: true,
      startMenuShortcut: true,
      shortcutCount: 2,
    })
    expect(runtimeStarts).toBe(1)
    expect(cleanupCalls).toBe(1)
    expect(log).toContain(
      'qualification cleanup: process=confirmed, profile=removed, profileError=none'
    )
    expect(readdirSync(root).some((name: string) => name.startsWith('adea-installer-'))).toBe(false)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}
test.each(['shortcut', 'full', 'unconfirmed'] as const)(
  'Windows %s qualification reaps the owned auto-launched worker',
  exerciseWindowsQualification
)

test('installer orchestration binds the installed Linux bytes and renderer receipt, and rejects a failed installer', async () => {
  const { mkdtempSync, writeFileSync, readFileSync, mkdirSync, rmSync } = require('node:fs')
  const { join } = require('node:path')
  const { tmpdir } = require('node:os')
  const { createHash } = require('node:crypto')
  const { EventEmitter } = require('node:events')
  const { DEFAULT_CLOUD_ORIGIN } = require('../apps/desktop/scripts/cloud-config.mjs')
  const root = mkdtempSync(join(tmpdir(), 'adea-native-fixture-'))
  const archive = join(root, 'Adea-' + identity.tag + '-linux-x64.tar.zst')
  const installer = join(root, 'Adea-' + identity.tag + '-linux-x64-Setup.tar.gz')
  const output = join(root, 'receipt.json')
  const payload = Buffer.from('fixture archive')
  const launcher = Buffer.alloc(4096)
  launcher.set([127, 69, 76, 70, 2])
  launcher.writeUInt16LE(62, 18)
  const wrapper = Buffer.concat([launcher, Buffer.from('ELECTROBUN_ARCHIVE_V1'), payload])
  const mainBytes = Buffer.from('installed main fixture')
  const hash = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex')
  const entries = [
    'Adea/bin/launcher',
    'Adea/bin/bun',
    'Adea/bin/libcef.so',
    'Adea/Resources/version.json',
    'Adea/Resources/main.js',
    'Adea/Resources/app/bun/index.js',
    'Adea/Resources/build.json',
    'Adea/Resources/app/client/index.html',
    'Adea/Resources/app/client/adea-desktop-target.json',
    'Adea/Resources/app/dev-runtime-sidecar/entry.js',
    'Adea/Resources/app/managed-pi/managed-pi-1.archive',
  ]
  const processEnv = {
    CI: 'true',
    GITHUB_ACTIONS: 'true',
    RUNNER_ENVIRONMENT: 'github-hosted',
    RELEASE_TAG: identity.tag,
    SOURCE_SHA: identity.sourceSha,
    WORKFLOW_SHA: identity.workflowSha,
    GITHUB_RUN_ID: identity.runId,
    GITHUB_RUN_ATTEMPT: '2',
    PATH: process.env.PATH,
  }
  let badExit = false
  let replacedWorker = false
  let replacedBuild = false
  let wrongBuild = false
  let replacedRuntime = false
  let permitPath = ''
  let preflightFailed = false
  let spawnCount = 0
  let fetchFailures = 1
  let preflightPreload = ''
  const phases: string[] = []
  const adapters = {
    reportPhase: (phase: string) => phases.push(phase),
    tempRoot: () => root,
    run: (_cmd: string, args: string[], options?: { cwd: string }) => {
      if (args[0] === '--zstd' && args[1] === '-tf') return entries.join('\n')
      if (args[0] === '--zstd' && args[1] === '-xf') {
        expect(args[4]).toBe('.')
        const runtime = join(options!.cwd, args[5])
        mkdirSync(require('node:path').dirname(runtime), { recursive: true })
        writeFileSync(runtime, launcher)
        return ''
      }
      if (args[0] === '-tf') return 'installer\nREADME.txt'
      if (args[0] === '-xf') {
        writeFileSync(join(args[3], 'installer'), wrapper)
        return ''
      }
      throw new Error('unexpected fixture command')
    },
    archiveText: (_path: string, entry: string) =>
      entry.endsWith('version.json')
        ? JSON.stringify({ version: identity.tag.slice(1) })
        : entry.endsWith('build.json')
          ? JSON.stringify({ mainProcess: wrongBuild ? 'cottontail' : 'bun' })
          : JSON.stringify({ mode: 'release', cloudOrigin: DEFAULT_CLOUD_ORIGIN }),
    boundedHash: (_cmd: string, args: string[]) =>
      hash(
        args.at(-1).endsWith('main.js') || args.at(-1).endsWith('index.js') ? mainBytes : launcher
      ),
    preflightWorkerGuard: (_runtime: string, _profile: string, env: any, cwd: string) => {
      preflightPreload = env.BUN_OPTIONS
      expect(preflightPreload.startsWith('--preload=')).toBe(true)
      expect(
        require('node:fs').existsSync(join(cwd, '.adea-ci/desktop-renderer-preload.mjs'))
      ).toBe(true)
      if (preflightFailed) throw new Error('fixture preflight failed')
    },
    spawn: (_file: string, _args: string[], options: any) => {
      spawnCount++
      expect(options.env.BUN_OPTIONS).toBe(preflightPreload)
      expect(
        require('node:fs').existsSync(join(options.cwd, '.adea-ci/desktop-renderer-preload.mjs'))
      ).toBe(true)
      const resources = join(options.env.XDG_DATA_HOME, 'dev.adea.desktop/stable/app/Resources')
      mkdirSync(join(resources, 'app/client'), { recursive: true })
      mkdirSync(join(resources, 'app/bun'), { recursive: true })
      mkdirSync(join(resources, '../bin'), { recursive: true })
      writeFileSync(
        join(resources, 'version.json'),
        JSON.stringify({ version: identity.tag.slice(1) })
      )
      writeFileSync(join(resources, 'main.js'), mainBytes)
      writeFileSync(
        join(resources, 'build.json'),
        JSON.stringify({ mainProcess: replacedBuild ? 'cottontail' : 'bun' })
      )
      writeFileSync(join(resources, 'app/bun/index.js'), replacedWorker ? 'replaced' : mainBytes)
      writeFileSync(
        options.env.ADEA_RELEASE_WORKER_ACK,
        options.env.ADEA_RELEASE_RENDERER_NONCE + '\n'
      )
      writeFileSync(join(resources, 'app/client/index.html'), '<html>fixture</html>')
      writeFileSync(join(resources, '../bin/launcher'), launcher)
      writeFileSync(join(resources, '../bin/bun'), replacedRuntime ? 'replaced' : launcher)
      permitPath = options.env.ADEA_RELEASE_WORKER_PERMIT
      writeFileSync(options.env.ADEA_RELEASE_TRACE, 'guard-installed\nentry-permitted\n')
      const origin = 'http://127.0.0.1:' + options.env.ADEA_SHELL_PORT
      writeFileSync(
        options.env.ADEA_RELEASE_RENDERER_OUTPUT,
        JSON.stringify({
          method: 'native-dom-raf-v1',
          guardInstalled: true,
          bootstrapDenied: true,
          offlineObserved: true,
          unexpectedActivity: false,
          origin,
          samples: 2,
          elapsedMs: 3100,
          visible: true,
          readyState: 'complete',
          width: 1280,
          height: 840,
          interactiveElements: 1,
          textLength: 10,
        })
      )
      const child: any = new EventEmitter()
      child.stdout = new EventEmitter()
      child.stderr = new EventEmitter()
      child.exitCode = badExit ? 1 : 0
      child.signalCode = null
      child.kill = () => true
      return child
    },
    fetch: async (url: string) => {
      if (fetchFailures > 0) {
        fetchFailures--
        throw new Error('earlier connection failure')
      }
      return url.endsWith('/adea-desktop-target.json')
        ? new Response(JSON.stringify({ mode: 'release', cloudOrigin: DEFAULT_CLOUD_ORIGIN }), {
            headers: { 'content-type': 'application/json' },
          })
        : new Response('<html>fixture</html>')
    },
    delay: async () => {},
  }
  try {
    writeFileSync(archive, payload)
    writeFileSync(installer, 'installer archive fixture')
    const args = {
      argv: ['bun', 'test', 'linux-x64', installer, archive, output],
      processEnv,
      host: 'linux',
      arch: 'x64',
      adapters,
    }
    await runInstallerSmoke(args)
    expect(phases).toEqual([
      'payload-validation',
      'payload-member-hashes',
      'disposable-profile',
      'runtime-extraction',
      'worker-preflight',
      'installer-launch',
      'native-renderer-wait',
      'owned-process-cleanup',
      'cleanup-finished',
    ])
    const receipt = JSON.parse(readFileSync(output, 'utf8'))
    const diagnostic = readFileSync(output + '.log', 'utf8')
    expect(diagnostic).toContain('worker stages:\nguard-installed\nentry-permitted')
    expect(diagnostic).toContain('guardAck=true, permit=true')
    expect(diagnostic).toContain('lastProbe=target-ok')
    expect(diagnostic).not.toContain('earlier connection failure')
    expect(receipt.rendererReady).toBe(true)
    expect(receipt.assets.map((x: any) => x.name)).toEqual([
      installer.split('/').at(-1),
      archive.split('/').at(-1),
    ])
    replacedWorker = true
    await expect(runInstallerSmoke(args)).rejects.toThrow('not installed payload evidence')
    replacedWorker = false
    replacedBuild = true
    await expect(runInstallerSmoke(args)).rejects.toThrow('not installed payload evidence')
    expect(require('node:fs').existsSync(permitPath)).toBe(false)
    replacedBuild = false
    wrongBuild = true
    const beforeWrongBuild = spawnCount
    await expect(runInstallerSmoke(args)).rejects.toThrow('Payload must select bundled Bun')
    expect(spawnCount).toBe(beforeWrongBuild)
    wrongBuild = false
    replacedRuntime = true
    await expect(runInstallerSmoke(args)).rejects.toThrow('Installed runtime differs')
    expect(require('node:fs').existsSync(permitPath)).toBe(false)
    replacedRuntime = false
    preflightFailed = true
    const beforeSpawn = spawnCount
    phases.length = 0
    await expect(runInstallerSmoke(args)).rejects.toThrow('fixture preflight failed')
    expect(phases.at(-1)).toBe('worker-preflight')
    expect(phases).not.toContain('installer-launch')
    expect(spawnCount).toBe(beforeSpawn)
    preflightFailed = false
    badExit = true
    await expect(runInstallerSmoke(args)).rejects.toThrow('exited unsuccessfully')
    await expect(runInstallerSmoke({ ...args, host: 'darwin' })).rejects.toThrow('matching OS')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('preflight extraction uses the provided directory as cwd and selects the exact member', () => {
  const calls: any[] = []
  extractPreflightRuntime(
    'archive.tar.zst',
    'native directory',
    'Adea/bin/bun.exe',
    (...args: any[]) => {
      calls.push(args)
      return ''
    }
  )
  expect(calls).toEqual([
    [
      'tar',
      ['--zstd', '-xf', 'archive.tar.zst', '-C', '.', 'Adea/bin/bun.exe'],
      { cwd: 'native directory' },
    ],
  ])
})

test('bounded archive reader extracts real fixture bytes and respects failed commands', async () => {
  const { mkdtempSync, writeFileSync, rmSync } = require('node:fs')
  const { join } = require('node:path')
  const { tmpdir } = require('node:os')
  const directory = mkdtempSync(join(tmpdir(), 'adea-tar-fixture-'))
  try {
    writeFileSync(join(directory, 'entry.txt'), 'fixture content')
    const archive = join(directory, 'fixture.tar.zst')
    run('tar', ['--zstd', '-cf', archive, '-C', directory, 'entry.txt'])
    expect(archiveText(archive, 'entry.txt')).toBe('fixture content')
    expect(() => archiveText(archive, 'missing.txt')).toThrow()
    await installerDelay(1)
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})

test('failure diagnostics retain only bounded fixed markers, not arbitrary process output', () => {
  const { EventEmitter } = require('node:events')
  const child = { stdout: new EventEmitter(), stderr: new EventEmitter() }
  const log: string[] = []
  const finish = captureSafeProcessOutput(child, 'installer', log, 96)
  child.stdout.emit('data', Buffer.from('secret-sentinel\nDecompressing application...\n'))
  child.stderr.emit('data', Buffer.from('AccessDenied\nother-private-data\n' + 'x'.repeat(100)))
  child.stdout.emit('data', Buffer.from('Installing application '))
  child.stdout.emit('data', Buffer.from('files...\nlate-private-data'))
  child.stderr.emit('data', Buffer.from('Bootstrap trace: windows integration: write shortcuts\n'))
  child.stderr.emit('data', Buffer.from('Created Windows shortcut: C:\\private\\Adea.lnk\n'))
  finish()
  expect(log.join('')).toContain('Decompressing application...')
  expect(log.join('')).toContain('AccessDenied')
  expect(log.join('')).toContain('Installing application files...')
  expect(log.join('')).toContain('windows integration: write shortcuts')
  expect(log.join('')).toContain('Created Windows shortcut:')
  expect(log.join('')).toContain('shortcutCount=1')
  expect(log.join('')).not.toContain('private')
  expect(log.join('')).toContain('limitReached=true')
  expect(log.join('')).not.toContain('secret-sentinel')
  expect(log.join('')).not.toContain('other-private-data')
  expect(log.join('')).not.toContain('late-private-data')
})

test('shortcut diagnostics count split messages without retaining private paths or double-counting overlap', () => {
  const { EventEmitter } = require('node:events')
  const child = { stdout: new EventEmitter(), stderr: new EventEmitter() }
  const log: string[] = []
  const finish = captureSafeProcessOutput(child, 'installer', log)
  child.stderr.emit('data', Buffer.from('Created Windows short'))
  child.stderr.emit('data', Buffer.from('cut: C:\\private\\desktop.lnk\n'))
  child.stderr.emit('data', Buffer.from('unrelated output\n'))
  child.stderr.emit('data', Buffer.from('Created Windows shortcut: C:\\private\\start.lnk\n'))
  child.stderr.emit('data', Buffer.from('Created Windows shortcut: C:\\private\\extra.lnk\n'))
  expect(finish.summary()).toMatchObject({
    markers: ['Created Windows shortcut:'],
    shortcutCount: 3,
    limitReached: false,
  })
  finish()
  expect(log.join('')).toContain('shortcutCount=3')
  expect(log.join('')).not.toContain('private')
})

test('unconfirmed Windows helper cleanup is retained as a fixed path-free marker', () => {
  const { EventEmitter } = require('node:events')
  const child = { stdout: new EventEmitter(), stderr: new EventEmitter() }
  const log: string[] = []
  const flush = captureSafeProcessOutput(child, 'installer', log)
  child.stderr.emit(
    'data',
    Buffer.from(
      'Windows shortcut helper termination could not be confirmed at C:\\private\\Adea.exe\n'
    )
  )
  expect(flush.summary().markers).toContain(
    'Windows shortcut helper termination could not be confirmed'
  )
  flush()
  expect(log.join('')).toContain('Windows shortcut helper termination could not be confirmed')
  expect(log.join('')).not.toContain('private')
})

test('native diagnostics capture both streams with a shared bound', () => {
  const { EventEmitter } = require('node:events')
  const child = { stdout: new EventEmitter(), stderr: new EventEmitter() }
  const log: string[] = []
  captureNativeOutput(child, log, 6)
  child.stderr.emit('data', Buffer.from('error'))
  child.stdout.emit('data', Buffer.from('more'))
  child.stderr.emit('data', Buffer.from('ignored'))
  expect(log).toEqual(['\n[native stderr] error', '\n[native stdout] m'])
})

test('macOS open shim records only the one exact expected launch and fails closed', () => {
  const { mkdtempSync, mkdirSync, rmSync, writeFileSync } = require('node:fs')
  const { join } = require('node:path')
  const { tmpdir } = require('node:os')
  const { spawnSync } = require('node:child_process')
  const root = mkdtempSync(join(tmpdir(), 'adea-open-shim-test-'))
  const ci = {
    CI: 'true',
    GITHUB_ACTIONS: 'true',
    RUNNER_ENVIRONMENT: 'github-hosted',
    PATH: process.env.PATH,
  }
  try {
    const incoming = join(root, 'incoming')
    mkdirSync(incoming)
    const env = macLaunchShim(root, incoming, ci)
    expect(env.ELECTROBUN_INSTALLER_UI_AUTOCLOSE).toBe('1')
    expect(ci).not.toHaveProperty('ELECTROBUN_INSTALLER_UI_AUTOCLOSE')
    expect(validateMacLaunchRequest(env)).toBe(false)
    const runShim = (args: string[], override: any = {}) =>
      spawnSync('open', args, { env: { ...env, ...override }, encoding: 'utf8' })
    expect(runShim(['-n', env.ADEA_RELEASE_EXPECTED_APP]).status).toBe(0)
    expect(validateMacLaunchRequest(env)).toBe(true)
    expect(runShim(['-n', env.ADEA_RELEASE_EXPECTED_APP]).status).not.toBe(0)
    expect(() => validateMacLaunchRequest(env)).toThrow('refused')
    rmSync(env.ADEA_RELEASE_LAUNCH_ERROR)
    rmSync(env.ADEA_RELEASE_LAUNCH_RECORD)
    for (const args of [
      [],
      ['-n', '/wrong.app'],
      ['-n', env.ADEA_RELEASE_EXPECTED_APP, 'extra'],
      ['-a', env.ADEA_RELEASE_EXPECTED_APP],
    ]) {
      expect(runShim(args).status).not.toBe(0)
      expect(() => validateMacLaunchRequest(env)).toThrow('refused')
      rmSync(env.ADEA_RELEASE_LAUNCH_ERROR)
    }
    expect(runShim(['-n', env.ADEA_RELEASE_EXPECTED_APP], { CI: 'false' }).status).not.toBe(0)
    rmSync(env.ADEA_RELEASE_LAUNCH_ERROR)
    writeFileSync(env.ADEA_RELEASE_LAUNCH_RECORD, 'wrong\n')
    expect(() => validateMacLaunchRequest(env)).toThrow('identity mismatch')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('packaged-runtime preflight exercises the worker guard and rejects missing CI identity', () => {
  const { mkdtempSync, rmSync, readFileSync, unlinkSync } = require('node:fs')
  const { join } = require('node:path')
  const { tmpdir } = require('node:os')
  const root = mkdtempSync(join(tmpdir(), 'adea-worker-preflight-'))
  const first = join(root, 'success'),
    second = join(root, 'failure'),
    third = join(root, 'missing-preload'),
    fourth = join(root, 'missing-module')
  require('node:fs').mkdirSync(first)
  require('node:fs').mkdirSync(second)
  require('node:fs').mkdirSync(third)
  require('node:fs').mkdirSync(fourth)
  const incoming = join(root, 'incoming')
  require('node:fs').mkdirSync(incoming)
  const differentCwd = join(root, 'cwd with spaces')
  require('node:fs').mkdirSync(differentCwd)
  const env = {
    ...isolatedInstallerEnv(process.env, root),
    ADEA_SHELL_PORT: '33333',
    BUN_OPTIONS: prepareCiPreload(incoming),
  }
  try {
    for (const name of [
      'desktop-renderer-preload.mjs',
      'desktop-renderer-worker.mjs',
      'desktop-worker-guard.mjs',
      'desktop-renderer-probe.mjs',
    ])
      expect(readFileSync(join(incoming, '.adea-ci', name))).toEqual(
        readFileSync(new URL(`./${name}`, import.meta.url))
      )
    expect(() => preflightWorkerGuard(process.execPath, first, env, differentCwd)).not.toThrow()
    expect(readFileSync(join(first, 'preflight.pid'), 'utf8')).toMatch(/^[a-f0-9]{48}\n\d+\n$/)
    expect(() =>
      preflightWorkerGuard(process.execPath, second, { ...env, CI: 'false' }, incoming)
    ).toThrow()
    expect(() =>
      preflightWorkerGuard(process.execPath, third, { ...env, BUN_OPTIONS: '' }, incoming)
    ).toThrow()
    expect(() => prepareCiPreload(incoming)).toThrow()
    unlinkSync(join(incoming, '.adea-ci/desktop-worker-guard.mjs'))
    expect(() => preflightWorkerGuard(process.execPath, fourth, env, incoming)).toThrow()
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('preload staging fails closed for unsafe paths on both host types', () => {
  const { mkdtempSync, mkdirSync, rmSync } = require('node:fs')
  const { join } = require('node:path')
  const root = mkdtempSync(join(require('node:os').tmpdir(), 'adea path negative '))
  try {
    const first = join(root, 'posix')
    const second = join(root, 'windows')
    mkdirSync(first)
    mkdirSync(second)
    expect(() => prepareCiPreload(first, 'linux')).toThrow('Cannot represent preload path')
    expect(() => prepareCiPreload(second, 'win32')).toThrow('Cannot represent preload path')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('trace or log failures cannot mask smoke failure or prevent either child cleanup', () => {
  const killed: string[] = []
  const log: string[] = []
  const primary = new Error('primary smoke failure')
  const params = {
    tracePath: '/trace',
    logPath: '/log',
    log,
    state: () => {
      throw new Error('state unavailable')
    },
    child: {
      kill() {
        killed.push('installer')
        throw new Error('already exited')
      },
    },
    nativeChild: {
      kill() {
        killed.push('native')
      },
    },
    flushes: [
      () => {
        throw new Error('diagnostic flush failed')
      },
      () => {
        killed.push('other flush')
      },
    ],
  }
  expect(() => {
    try {
      throw primary
    } finally {
      finalizeSmoke(params, {
        exists: () => true,
        read: () => {
          throw new Error('trace disappeared')
        },
        write: () => {
          throw new Error('log unavailable')
        },
      })
    }
  }).toThrow(primary)
  expect(killed).toEqual(['other flush', 'installer', 'native'])
  expect(log.join('')).toContain('worker stages: unavailable')
  expect(log.join('')).toContain('smoke state: unavailable')
})

test('failure trace retains only fixed worker stages', () => {
  const log: string[] = []
  let output = ''
  finalizeSmoke(
    {
      tracePath: 'ignored',
      logPath: 'ignored',
      log,
      state: () => '',
      child: { kill() {} },
    },
    {
      exists: () => true,
      read: () =>
        'guard-installed\nsecret-sentinel\nentry-permitted\nprobe-origin-mismatch\nprobe-origin-absent-same-origin\nprobe-host-mismatch\nprivate path\n',
      write: (_path: string, text: string) => {
        output = text
      },
    }
  )
  expect(output).toContain('guard-installed\nentry-permitted')
  expect(output).toContain('probe-origin-mismatch')
  expect(output).toContain('probe-origin-absent-same-origin\nprobe-host-mismatch')
  expect(output).not.toContain('secret-sentinel')
  expect(output).not.toContain('private path')
})

test('startup trace read is capped even for a larger file', () => {
  const { mkdtempSync, writeFileSync, rmSync } = require('node:fs')
  const { join } = require('node:path')
  const { tmpdir } = require('node:os')
  const root = mkdtempSync(join(tmpdir(), 'adea-trace-bound-'))
  try {
    const path = join(root, 'trace')
    writeFileSync(path, 'x'.repeat(33000))
    expect(readBoundedTrace(path)).toHaveLength(32768)
    expect(() => readBoundedTrace(join(root, 'missing'))).toThrow()
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
