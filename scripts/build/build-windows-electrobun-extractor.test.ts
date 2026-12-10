import { createHash } from 'node:crypto'
import { afterEach, describe, expect, test } from 'bun:test'
import {
  mkdirSync,
  mkdtempSync,
  existsSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { Readable } from 'node:stream'
import {
  ELECTROBUN_SOURCE_COMMIT,
  ELECTROBUN_VERSION,
  ZIG_VERSION,
  ZIG_WINDOWS_TARGET,
  assertWindowsX64GuiExecutable,
  buildPatchedWindowsInstaller,
  disposableRunnerTemp,
  downloadPinnedZig,
  installPatchedExtractor,
  run,
  validateWindowsDevkitManifest,
} from './build-windows-electrobun-extractor.ts'

const temporaryDirectories: string[] = []
const repositoryRoot = resolve(import.meta.dir, '../..')

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, { recursive: true, force: true })
  }
})

function makeTemporaryDirectory() {
  const directory = mkdtempSync(join(tmpdir(), 'adea-windows-extractor-test-'))
  temporaryDirectories.push(directory)
  return directory
}

function makePeGuiExecutable(marker: number) {
  const bytes = Buffer.alloc(0x100)
  bytes.write('MZ', 0, 'ascii')
  bytes.writeUInt32LE(0x40, 0x3c)
  bytes.write('PE\0\0', 0x40, 'ascii')
  bytes.writeUInt16LE(0x8664, 0x44)
  bytes.writeUInt16LE(0x20b, 0x58)
  bytes.writeUInt16LE(2, 0x9c)
  bytes[0xff] = marker
  return bytes
}

function windowsDevkitManifest() {
  return {
    schemaVersion: 1,
    product: { name: 'electrobun', version: ELECTROBUN_VERSION },
    target: { os: 'win', arch: 'x64' },
    layout: { runtime: { extractor: 'extractor.exe' } },
  }
}

function fakeZigResponse(bytes: Buffer, url = 'https://ziglang.org/download/test.zip') {
  return {
    ok: true,
    body: Readable.toWeb(Readable.from([bytes])),
    url,
  }
}

function spawnSuccess(_command: string, _args: string[], options: any) {
  expect(options.encoding).toBe('utf8')
  expect(options.maxBuffer).toBe(8 * 1024 * 1024)
  expect(options.stdio).toEqual(['ignore', 'pipe', 'pipe'])
  return { status: 0, stdout: '  pinned output\n', stderr: '' }
}

function makeBuildRunner(
  runnerTemp: string,
  {
    upstreamCommit = ELECTROBUN_SOURCE_COMMIT,
    tarVersion = 'bsdtar 3.7.7',
    zigVersion = ZIG_VERSION,
    produceInstaller = true,
    failAt,
  }: {
    upstreamCommit?: string
    tarVersion?: string
    zigVersion?: string
    produceInstaller?: boolean
    failAt?: string
  } = {}
) {
  const commands: Array<{ command: string; args: string[]; env?: Record<string, string> }> = []
  const runCommand = (command: string, args: string[], options: any = {}) => {
    commands.push({ command, args, env: options.env })
    const label = `${command} ${args.join(' ')}`
    if (failAt && label.includes(failAt)) throw new Error(`injected command failure: ${failAt}`)

    if (command === process.execPath && args[0] === 'x' && args[3] === 'prepare') {
      const core = join(
        options.env.HUTCH_HOME,
        'releases',
        'electrobun',
        ELECTROBUN_VERSION,
        'windows-x64'
      )
      mkdirSync(core, { recursive: true })
      writeFileSync(join(core, 'native-devkit.json'), JSON.stringify(windowsDevkitManifest()))
      writeFileSync(join(core, 'extractor.exe'), makePeGuiExecutable(9))
      writeFileSync(join(core, 'runtime.dll'), 'official runtime')
      return ''
    }

    if (command === 'git' && args[0] === 'init') {
      mkdirSync(args[1], { recursive: true })
      return ''
    }
    if (command === 'git' && args.includes('rev-parse')) return upstreamCommit
    if (args[0] === '--version' && command.endsWith('tar.exe')) return tarVersion
    if (args[0] === '-xf' && command.endsWith('tar.exe')) {
      mkdirSync(join(args[3], `zig-x86_64-windows-${ZIG_VERSION}`), { recursive: true })
      writeFileSync(join(args[3], `zig-x86_64-windows-${ZIG_VERSION}`, 'zig.exe'), 'fake zig')
      return ''
    }
    if (args[0] === 'version' && command.endsWith('zig.exe')) return zigVersion
    if (args[0] === 'cc' && command.endsWith('zig.exe')) {
      writeFileSync(args[args.indexOf('-o') + 1]!, 'synthetic shortcut helper')
      return ''
    }
    if (args[0] === 'build' && command.endsWith('zig.exe') && args[1] !== 'test') {
      const extractor = join(options.cwd, 'zig-out', 'bin')
      mkdirSync(extractor, { recursive: true })
      writeFileSync(join(extractor, 'extractor.exe'), makePeGuiExecutable(10))
      return ''
    }
    if (command === process.execPath && args.includes('--env=stable')) {
      if (produceInstaller) {
        const artifactDir = join(options.cwd, 'artifacts')
        mkdirSync(artifactDir, { recursive: true })
        writeFileSync(join(artifactDir, 'win-x64-Adea-Setup.zip'), 'synthetic installer')
      }
      return ''
    }
    return ''
  }
  const env = {
    RUNNER_TEMP: runnerTemp,
    GITHUB_ACTIONS: 'true',
    GITHUB_RUN_ID: 'test-run',
    GITHUB_RUN_ATTEMPT: '1',
    WINDIR: join(runnerTemp, 'Windows'),
  }
  return { commands, env, runCommand }
}

describe('Windows Electrobun extractor source build', () => {
  test('pins upstream source and a Windows GUI toolchain build', () => {
    expect(ELECTROBUN_VERSION).toBe('2.0.5')
    expect(ELECTROBUN_SOURCE_COMMIT).toBe('d06abc9edf0b4e55116129cabbfe17bf89e11791')
    expect(ZIG_VERSION).toBe('0.17.0')
    expect(repositoryRoot).toBe(resolve(import.meta.dir, '../..'))
    const builder = readFileSync(
      resolve(repositoryRoot, 'scripts/build/build-windows-electrobun-extractor.ts'),
      'utf8'
    )
    expect(builder).toContain('b5663f69581dcf391293fbf16c06cb80d81d806545ce618b4d0bab7f0eb8c428')
    expect(builder).toContain('100_268_137')
    expect(builder).not.toContain("'apply'")
  })

  test('accepts only the pinned Windows x64 Electrobun devkit manifest', () => {
    expect(validateWindowsDevkitManifest(windowsDevkitManifest())).toBe('extractor.exe')
    expect(() =>
      validateWindowsDevkitManifest({
        ...windowsDevkitManifest(),
        target: { os: 'win', arch: 'arm64' },
      })
    ).toThrow('does not match the pinned Electrobun 2.0.5 Windows x64 devkit')
    expect(() =>
      validateWindowsDevkitManifest({
        ...windowsDevkitManifest(),
        product: { name: 'electrobun', version: '2.0.1' },
      })
    ).toThrow('does not match the pinned Electrobun 2.0.5 Windows x64 devkit')
    expect(() =>
      validateWindowsDevkitManifest({
        ...windowsDevkitManifest(),
        layout: { runtime: { extractor: '../extractor.exe' } },
      })
    ).toThrow()
  })

  test('rejects a console, non-x64, malformed, or non-PE extractor', () => {
    expect(() => assertWindowsX64GuiExecutable(makePeGuiExecutable(1))).not.toThrow()

    const consoleExecutable = makePeGuiExecutable(2)
    consoleExecutable.writeUInt16LE(3, 0x9c)
    expect(() => assertWindowsX64GuiExecutable(consoleExecutable)).toThrow('GUI subsystem')

    const nonX64Executable = makePeGuiExecutable(3)
    nonX64Executable.writeUInt16LE(0x14c, 0x44)
    expect(() => assertWindowsX64GuiExecutable(nonX64Executable)).toThrow('not Windows x64')
    expect(() => assertWindowsX64GuiExecutable(Buffer.from('not an executable'))).toThrow()
  })

  test('replaces only the copied core extractor and verifies both byte identities', async () => {
    const directory = makeTemporaryDirectory()
    const officialCoreRoot = join(directory, 'official')
    const patchedCoreRoot = join(directory, 'patched')
    const builtExtractor = join(directory, 'built-extractor.exe')
    mkdirSync(officialCoreRoot)
    const officialBytes = makePeGuiExecutable(4)
    const patchedBytes = makePeGuiExecutable(5)
    writeFileSync(
      join(officialCoreRoot, 'native-devkit.json'),
      JSON.stringify(windowsDevkitManifest())
    )
    writeFileSync(join(officialCoreRoot, 'extractor.exe'), officialBytes)
    writeFileSync(join(officialCoreRoot, 'native-runtime.dll'), 'official runtime')
    writeFileSync(builtExtractor, patchedBytes)

    const result = await installPatchedExtractor({
      officialCoreRoot,
      patchedCoreRoot,
      builtExtractor,
    })

    expect(result.extractorName).toBe('extractor.exe')
    expect(readFileSync(join(officialCoreRoot, 'extractor.exe'))).toEqual(officialBytes)
    expect(readFileSync(join(patchedCoreRoot, 'extractor.exe'))).toEqual(patchedBytes)
    expect(readFileSync(join(patchedCoreRoot, 'native-runtime.dll'), 'utf8')).toBe(
      'official runtime'
    )
    expect(readFileSync(join(patchedCoreRoot, 'native-devkit.json'), 'utf8')).toBe(
      JSON.stringify(windowsDevkitManifest())
    )
  })

  test('downloads Zig only from the pinned host and verifies size and digest', async () => {
    const directory = makeTemporaryDirectory()
    const archivePath = join(directory, 'zig.zip')
    const bytes = Buffer.from('synthetic pinned Zig archive')
    const digest = createHash('sha256').update(bytes).digest('hex')

    await downloadPinnedZig(archivePath, {
      fetchImpl: async (url, options) => {
        expect(url).toBe('https://ziglang.org/download/0.17.0/zig-x86_64-windows-0.17.0.zip')
        expect(options).toEqual({ redirect: 'follow' })
        return fakeZigResponse(bytes)
      },
      expectedSize: bytes.length,
      expectedSha256: digest,
    })
    expect(readFileSync(archivePath)).toEqual(bytes)

    await expect(
      downloadPinnedZig(join(directory, 'bad-host.zip'), {
        fetchImpl: async () => fakeZigResponse(bytes, 'https://example.com/zig.zip'),
        expectedSize: bytes.length,
        expectedSha256: digest,
      })
    ).rejects.toThrow('redirected away from ziglang.org')
    await expect(
      downloadPinnedZig(join(directory, 'bad-size.zip'), {
        fetchImpl: async () => fakeZigResponse(bytes),
        expectedSize: bytes.length + 1,
        expectedSha256: digest,
      })
    ).rejects.toThrow('unexpected size')
    await expect(
      downloadPinnedZig(join(directory, 'bad-digest.zip'), {
        fetchImpl: async () => fakeZigResponse(bytes),
        expectedSize: bytes.length,
        expectedSha256: '0'.repeat(64),
      })
    ).rejects.toThrow('failed its official SHA-256 check')
    await expect(
      downloadPinnedZig(join(directory, 'unavailable.zip'), {
        fetchImpl: async () => ({ ok: false, body: null, url: 'https://ziglang.org/zig.zip' }),
      })
    ).rejects.toThrow('Could not download pinned Zig')
  })

  test('runs subprocesses with bounded output handling and reports failures', () => {
    expect(run('tool', ['version'], { capture: true, spawnProcess: spawnSuccess })).toBe(
      'pinned output'
    )
    expect(
      run('tool', ['build'], {
        spawnProcess: () => ({ status: 0, stdout: 'unused', stderr: '' }),
      })
    ).toBe('')
    expect(() =>
      run('tool', ['build'], {
        // A spawn that never started has no status, exactly as `spawnSync` reports it.
        spawnProcess: () => ({
          status: null,
          error: Object.assign(new Error('not found'), { code: 'ENOENT' }),
        }),
      })
    ).toThrow('not found')
    expect(() =>
      run('tool', ['build'], {
        spawnProcess: () => ({ status: 2, stderr: 'compiler failed' }),
      })
    ).toThrow('tool exited with status 2: compiler failed')
    expect(() =>
      run('tool', ['build'], { spawnProcess: () => ({ status: 1, stderr: '' }) })
    ).toThrow('tool exited with status 1')
  })

  test('builds the patched installer with pinned tools and cleans disposable state', async () => {
    const directory = makeTemporaryDirectory()
    const runnerTemp = join(directory, 'runner-temp')
    const repository = join(directory, 'repository')
    const shellRoot = join(repository, 'apps', 'desktop', 'shell')
    mkdirSync(shellRoot, { recursive: true })
    mkdirSync(runnerTemp)
    const fake = makeBuildRunner(runnerTemp)
    const archive = Buffer.from('synthetic pinned Zig archive')
    const digest = createHash('sha256').update(archive).digest('hex')
    let time = 0
    const stages: string[] = []

    await buildPatchedWindowsInstaller({
      repositoryRoot: repository,
      env: fake.env,
      platform: 'win32',
      arch: 'x64',
      runCommand: fake.runCommand,
      fetchImpl: async () => fakeZigResponse(archive),
      zigArchiveSize: archive.length,
      zigArchiveSha256: digest,
      now: () => (time += 10),
      logStage: (message: string) => stages.push(message),
    })

    expect(stages).toEqual(
      [
        'hutch-prepare',
        'source-and-patch',
        'zig-download-and-verification',
        'zig-extraction-and-verification',
        'shortcut-helper',
        'shortcut-tests',
        'extractor-build',
        'patched-core',
        'installer-package',
      ].map((stage) => `Windows installer stage ${stage}: 10 ms`)
    )
    expect(existsSync(join(shellRoot, 'artifacts', 'win-x64-Adea-Setup.zip'))).toBe(true)
    expect(readdirSync(runnerTemp)).toEqual([])
    expect(
      fake.commands.filter(({ args }) => args[0] === 'x').map(({ command }) => command)
    ).toEqual(Array(3).fill(process.execPath))
    expect(
      fake.commands.some(
        ({ command, args }) => command === 'git' && args.includes(ELECTROBUN_SOURCE_COMMIT)
      )
    ).toBe(true)
    const patchStep = fake.commands.find(
      ({ command, args }) =>
        command === process.execPath && args[1] === 'adea-patch-electrobun-shortcuts'
    )
    expect(patchStep?.args).toEqual([
      'x',
      'adea-patch-electrobun-shortcuts',
      expect.stringMatching(/electrobun-source$/),
    ])
    expect(
      fake.commands.some(({ command, args }) => command === 'git' && args[0] === 'apply')
    ).toBe(false)
    const helperIndex = fake.commands.findIndex(
      ({ command, args }) => command.endsWith('zig.exe') && args[0] === 'cc'
    )
    const testIndex = fake.commands.findIndex(
      ({ command, args }) => command.endsWith('zig.exe') && args[1] === 'test'
    )
    expect(helperIndex).toBeGreaterThan(-1)
    expect(testIndex).toBeGreaterThan(helperIndex)
    const helperArgs = fake.commands[helperIndex]!.args
    expect(fake.commands[testIndex]!.env?.ELECTROBUN_WINDOWS_SHORTCUT_TEST_HELPER).toBe(
      helperArgs[helperArgs.indexOf('-o') + 1]
    )
    // Every Windows binary targets a baseline CPU, never the build runner's own.
    expect(helperArgs).toEqual(
      expect.arrayContaining(['-target', 'x86_64-windows-gnu', '-mcpu=x86_64_v2'])
    )
    const zigBuilds = fake.commands.filter(
      ({ command, args }) => command.endsWith('zig.exe') && args[0] === 'build'
    )
    expect(zigBuilds).toHaveLength(2)
    for (const { args } of zigBuilds)
      expect(args).toEqual(expect.arrayContaining(ZIG_WINDOWS_TARGET))
    expect(
      fake.commands.some(
        ({ command, args }) => command === process.execPath && args.includes('--env=stable')
      )
    ).toBe(true)
  })

  test('rejects unsupported hosts and incomplete disposable-runner identity', async () => {
    const directory = makeTemporaryDirectory()
    const runnerTemp = join(directory, 'runner-temp')
    mkdirSync(runnerTemp)
    await expect(
      buildPatchedWindowsInstaller({ platform: 'darwin', arch: 'x64', env: {} })
    ).rejects.toThrow('requires a native Windows x64 runner')
    await expect(
      buildPatchedWindowsInstaller({ platform: 'win32', arch: 'arm64', env: {} })
    ).rejects.toThrow('requires a native Windows x64 runner')

    const incomplete = {
      RUNNER_TEMP: runnerTemp,
      GITHUB_ACTIONS: 'true',
      GITHUB_RUN_ID: 'test-run',
    }
    await expect(
      buildPatchedWindowsInstaller({ platform: 'win32', arch: 'x64', env: incomplete })
    ).rejects.toThrow('requires a GitHub Actions runner')
    expect(readdirSync(runnerTemp)).toEqual([])
  })

  test('accepts a CircleCI cloud Windows executor with a job-owned temp dir only', async () => {
    const directory = makeTemporaryDirectory()
    const runnerTemp = join(directory, 'runner-temp')
    mkdirSync(runnerTemp)
    const circle = {
      CIRCLECI: 'true',
      CIRCLE_BUILD_NUM: '4821',
      ADEA_CI_RESOURCE_CLASS: 'windows.medium',
      RUNNER_TEMP: runnerTemp,
    }
    expect(disposableRunnerTemp(circle)).toBe(runnerTemp)
    expect(disposableRunnerTemp({ ...circle, ADEA_CI_RESOURCE_CLASS: 'windows.large' })).toBe(
      runnerTemp
    )
    // GitHub Actions keeps its existing identity check.
    expect(
      disposableRunnerTemp({
        GITHUB_ACTIONS: 'true',
        GITHUB_RUN_ID: '1',
        GITHUB_RUN_ATTEMPT: '1',
        RUNNER_TEMP: runnerTemp,
      })
    ).toBe(runnerTemp)

    const refused: Record<string, string | undefined>[] = [
      {},
      // An undeclared self-hosted CircleCI class still matches nothing: the host has to be named,
      // either as a cloud executor here or as a GitLab CI build host below.
      { ...circle, ADEA_CI_RESOURCE_CLASS: 'adea-ai/windows' },
      { ...circle, ADEA_CI_RESOURCE_CLASS: undefined },
      { ...circle, ADEA_CI_RESOURCE_CLASS: 'medium' },
      { ...circle, CIRCLECI: undefined },
      { ...circle, CIRCLECI: 'false' },
      { ...circle, CIRCLE_BUILD_NUM: undefined },
      { ...circle, CIRCLE_BUILD_NUM: '0' },
      { ...circle, CIRCLE_BUILD_NUM: '12x' },
      { ...circle, RUNNER_TEMP: undefined },
      { ...circle, RUNNER_TEMP: 'relative/temp' },
      { ...circle, RUNNER_TEMP: join(directory, 'missing') },
      { ...circle, RUNNER_TEMP: join(directory, 'file') },
      // A CircleCI job cannot borrow the GitHub branch with a partial identity.
      { ...circle, GITHUB_ACTIONS: 'true' },
    ]
    writeFileSync(join(directory, 'file'), '')
    for (const env of refused) expect(disposableRunnerTemp(env)).toBeUndefined()

    await expect(
      buildPatchedWindowsInstaller({
        platform: 'win32',
        arch: 'x64',
        env: { ...circle, ADEA_CI_RESOURCE_CLASS: 'adea-ai/windows' },
      })
    ).rejects.toThrow('declared GitLab CI build host')
    expect(readdirSync(runnerTemp)).toEqual([])
  })

  test('accepts a declared GitLab CI Windows build host with a job-owned temp dir only', () => {
    const directory = makeTemporaryDirectory()
    const runnerTemp = join(directory, 'runner-temp')
    mkdirSync(runnerTemp)
    const gitlab = {
      GITLAB_CI: 'true',
      CI_PIPELINE_ID: '3136152563',
      ADEA_CI_BUILD_HOST: 'adea-windows-11',
      RUNNER_TEMP: runnerTemp,
    }
    expect(disposableRunnerTemp(gitlab)).toBe(runnerTemp)
    // The CircleCI and GitHub branches are unaffected by the GitLab one.
    expect(disposableRunnerTemp({ ...gitlab, GITLAB_CI: undefined })).toBeUndefined()

    const refused: Record<string, string | undefined>[] = [
      // A host that is not declared, a developer machine included, still matches nothing.
      { ...gitlab, ADEA_CI_BUILD_HOST: undefined },
      { ...gitlab, ADEA_CI_BUILD_HOST: 'WINDOWS11' },
      { ...gitlab, ADEA_CI_BUILD_HOST: 'amf-laptop' },
      { ...gitlab, GITLAB_CI: 'false' },
      { ...gitlab, CI_PIPELINE_ID: undefined },
      { ...gitlab, CI_PIPELINE_ID: '0' },
      { ...gitlab, CI_PIPELINE_ID: 'abc' },
      { ...gitlab, RUNNER_TEMP: undefined },
      { ...gitlab, RUNNER_TEMP: 'relative\\temp' },
      { ...gitlab, RUNNER_TEMP: join(directory, 'missing') },
      // A CircleCI identity without a declared cloud class is refused, whichever branch it takes.
      { ...gitlab, GITLAB_CI: undefined, CIRCLECI: 'true' },
    ]
    for (const env of refused) expect(disposableRunnerTemp(env)).toBeUndefined()
  })

  test('builds the patched installer on a CircleCI cloud Windows executor', async () => {
    const directory = makeTemporaryDirectory()
    const runnerTemp = join(directory, 'runner-temp')
    const repository = join(directory, 'repository')
    mkdirSync(join(repository, 'apps', 'desktop', 'shell'), { recursive: true })
    mkdirSync(runnerTemp)
    const fake = makeBuildRunner(runnerTemp)
    const archive = Buffer.from('synthetic pinned Zig archive')
    const digest = createHash('sha256').update(archive).digest('hex')
    const { GITHUB_ACTIONS, GITHUB_RUN_ID, GITHUB_RUN_ATTEMPT, ...rest } = fake.env
    expect([GITHUB_ACTIONS, GITHUB_RUN_ID, GITHUB_RUN_ATTEMPT]).toEqual(['true', 'test-run', '1'])
    await buildPatchedWindowsInstaller({
      repositoryRoot: repository,
      env: {
        ...rest,
        CIRCLECI: 'true',
        CIRCLE_BUILD_NUM: '4821',
        ADEA_CI_RESOURCE_CLASS: 'windows.medium',
      },
      platform: 'win32',
      arch: 'x64',
      runCommand: fake.runCommand,
      fetchImpl: async () => fakeZigResponse(archive),
      zigArchiveSize: archive.length,
      zigArchiveSha256: digest,
      logStage: () => {},
    })
    expect(
      fake.commands.some(
        ({ command, args }) => command === process.execPath && args.includes('--env=stable')
      )
    ).toBe(true)
    expect(readdirSync(runnerTemp)).toEqual([])
  })

  test('cleans temporary roots when a pinned-upstream command or tool check fails', async () => {
    const directory = makeTemporaryDirectory()
    const runnerTemp = join(directory, 'runner-temp')
    const repository = join(directory, 'repository')
    mkdirSync(join(repository, 'apps', 'desktop', 'shell'), { recursive: true })
    mkdirSync(runnerTemp)
    const archive = Buffer.from('synthetic pinned Zig archive')
    const digest = createHash('sha256').update(archive).digest('hex')
    const cases = [
      {
        run: { upstreamCommit: 'unexpected-commit' },
        message: 'does not match the pinned upstream commit',
      },
      { run: { tarVersion: 'tar 3.7.7' }, message: 'requires the qualified system bsdtar' },
      { run: { zigVersion: '0.15.2' }, message: 'does not report the pinned version' },
      { run: { produceInstaller: false }, message: 'did not produce the Windows installer ZIP' },
      {
        run: { failAt: 'adea-patch-electrobun-shortcuts' },
        message: 'injected command failure: adea-patch-electrobun-shortcuts',
      },
    ]

    for (const scenario of cases) {
      const fake = makeBuildRunner(runnerTemp, scenario.run)
      const stages: string[] = []
      await expect(
        buildPatchedWindowsInstaller({
          repositoryRoot: repository,
          env: fake.env,
          platform: 'win32',
          arch: 'x64',
          runCommand: fake.runCommand,
          fetchImpl: async () => fakeZigResponse(archive),
          zigArchiveSize: archive.length,
          zigArchiveSha256: digest,
          now: () => 42,
          logStage: (message: string) => stages.push(message),
        })
      ).rejects.toThrow(scenario.message)
      expect(stages.at(-1)).toMatch(/^Windows installer stage [a-z-]+: 0 ms$/)
      expect(readdirSync(runnerTemp)).toEqual([])
      rmSync(join(shellRootPath(repository), 'artifacts'), { recursive: true, force: true })
    }
  })
})

function shellRootPath(repository: string) {
  return join(repository, 'apps', 'desktop', 'shell')
}
