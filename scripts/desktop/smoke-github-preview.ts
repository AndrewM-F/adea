// This observes private candidate bytes; it never authorizes release or asserts OS trust.
//
// The host module for apps/desktop/scripts/smoke-github-preview.ts, whose IO runs on Effect.
import { spawn, type ChildProcess } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { lstat, mkdir, mkdtemp, readFile, realpath, rm } from 'node:fs/promises'
import { isAbsolute, join, relative, resolve } from 'node:path'
import { observeInstalledApp } from '@adea-ai/app-framework/installer-observation'
import { releasePlatform } from '@adea-ai/app-framework/release-steps'
import { Effect } from 'effect'

import {
  readDispatch,
  verifyGitlabAdmission,
  verifyGitlabTag,
} from '../release/hosted-desktop-evidence.ts'
import { hostCommandEffect } from '../tooling/host-command.ts'
import { HostOperationFailure, hostNative, hostSync, runHostMain } from '../tooling/host-effect.ts'
import {
  githubPreviewStageConfig,
  type DesktopReleaseConfig,
} from '../../apps/desktop/scripts/github-release-config.ts'

type SmokeReleaseConfig = DesktopReleaseConfig & {
  appName: string
  appId: string
  offlineExpectedReads?: string[]
  offlinePolicy?: unknown
  sidecars?: unknown
}

const fail = (message: string) => Effect.fail(new HostOperationFailure(new Error(message)))

function toolEffect(
  program: string,
  args: readonly string[],
  opts: { cwd?: string; env?: NodeJS.ProcessEnv } = {}
): Effect.Effect<string, HostOperationFailure> {
  return hostCommandEffect(program, args, { ...opts, capture: true, timeoutMs: 180_000 }).pipe(
    Effect.flatMap((result) =>
      result.status === 0
        ? Effect.succeed(result.stdout.trim())
        : fail('Native preview command failed: ' + program)
    ),
    Effect.mapError(
      () => new HostOperationFailure(new Error('Native preview command failed: ' + program))
    )
  )
}

function hashFileEffect(path: string): Effect.Effect<string, HostOperationFailure> {
  return hostNative(async () => {
    const hash = createHash('sha256')
    for await (const bytes of createReadStream(path)) hash.update(bytes)
    return hash.digest('hex')
  })
}

function hashArchiveEntryEffect(
  tar: string,
  archive: string,
  entry: string
): Effect.Effect<string, HostOperationFailure> {
  return hostNative(
    (signal) =>
      new Promise<string>((resolveHash, rejectHash) => {
        const child = spawn(tar, ['-xOf', archive, entry], {
          stdio: ['ignore', 'pipe', 'ignore'],
          windowsHide: true,
        })
        const onAbort = () => child.kill('SIGKILL')
        signal.addEventListener('abort', onAbort, { once: true })
        const hash = createHash('sha256')
        child.stdout.on('data', (chunk: Buffer) => hash.update(chunk))
        child.once('error', (error) => {
          signal.removeEventListener('abort', onAbort)
          rejectHash(error)
        })
        child.once('close', (code) => {
          signal.removeEventListener('abort', onAbort)
          if (code !== 0)
            rejectHash(
              new Error('Installed launcher differs from the exact staged updater archive')
            )
          else resolveHash(hash.digest('hex'))
        })
      })
  )
}

function checkInstalledLauncherEffect(
  installed: string,
  archive: string,
  env: NodeJS.ProcessEnv
): Effect.Effect<void, HostOperationFailure> {
  return Effect.gen(function* () {
    if (!(yield* hostNative(() => lstat(installed))).isFile())
      return yield* fail('Missing regular installed launcher')
    const windows = process.platform === 'win32'
    const root = env.SystemRoot
    if (windows && (!root || !isAbsolute(root)))
      return yield* fail('Missing Windows system directory')
    const tar = windows ? join(root!, 'System32', 'tar.exe') : '/usr/bin/tar'
    const archiveDigest = yield* hashArchiveEntryEffect(
      tar,
      archive,
      'Adea/bin/' + (windows ? 'launcher.exe' : 'launcher')
    )
    const installedDigest = yield* hashFileEffect(installed)
    if (archiveDigest !== installedDigest)
      return yield* fail('Installed launcher differs from the exact staged updater archive')
  })
}

function checkInstalledVersionEffect(
  resourceRoot: string,
  version: string
): Effect.Effect<void, HostOperationFailure> {
  return Effect.gen(function* () {
    const filename = join(resourceRoot, 'version.json')
    const info = yield* hostNative(() => lstat(filename))
    if (!info.isFile() || info.size < 1 || info.size > 65_536)
      return yield* fail('Missing regular installed version metadata')
    const data = JSON.parse(yield* hostNative(() => readFile(filename, 'utf8'))) as {
      version?: unknown
    }
    if (data.version !== version)
      return yield* fail('Installed version does not match exact preview tag')
  })
}

function requireBridgeEffect(
  profile: string,
  child?: ChildProcess
): Effect.Effect<void, HostOperationFailure> {
  return Effect.gen(function* () {
    const path = join(profile, 'logs', 'shell.log')
    const deadline = Date.now() + 120_000
    while (Date.now() < deadline) {
      if (child && (child.exitCode != null || child.signalCode != null))
        return yield* fail('Installed application exited before renderer readiness')
      const log = yield* hostNative(() => readFile(path, 'utf8')).pipe(
        Effect.orElseSucceed(() => '')
      )
      if (/^.*desktop shell: startup renderer-bridge-ready \d+ms/m.test(log)) return
      yield* Effect.sleep(500)
    }
    return yield* fail('No real renderer bridge handshake from the installed candidate')
  })
}

function launchEnvironmentEffect(
  env: NodeJS.ProcessEnv,
  home: string
): Effect.Effect<NodeJS.ProcessEnv, HostOperationFailure> {
  return hostSync(() => {
    const probe = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response(null) })
    const port = String(probe.port)
    probe.stop()
    return { ...env, ADEA_DATA_DIR: home, ADEA_SHELL_PORT: port, ADEA_STARTUP_TRACE: '1' }
  })
}

function waitChildExitEffect(child: ChildProcess): Effect.Effect<void> {
  return Effect.callback((resume) => {
    if (child.exitCode != null || child.signalCode != null) {
      resume(Effect.void)
      return
    }
    const done = () => resume(Effect.void)
    child.once('exit', done)
    child.once('close', done)
    return Effect.sync(() => {
      child.off('exit', done)
      child.off('close', done)
    })
  })
}

function launchEffect(
  file: string,
  label: string,
  scratch: string,
  env: NodeJS.ProcessEnv
): Effect.Effect<void, HostOperationFailure> {
  return Effect.scoped(
    Effect.gen(function* () {
      const home = join(scratch, label)
      yield* hostNative(() => mkdir(home, { mode: 0o700 }))
      const isolated: NodeJS.ProcessEnv = {
        ...(yield* launchEnvironmentEffect(env, home)),
        HOME: home,
        XDG_DATA_HOME: join(home, 'data'),
        XDG_CONFIG_HOME: join(home, 'config'),
        XDG_CACHE_HOME: join(home, 'cache'),
        XDG_STATE_HOME: join(home, 'state'),
      }
      const processHandle = yield* Effect.acquireRelease(
        hostSync(() => spawn(file, [], { env: isolated, stdio: 'ignore', windowsHide: true })),
        (child) =>
          Effect.gen(function* () {
            if (child.exitCode == null && child.signalCode == null) {
              try {
                child.kill()
              } catch {
                // already gone
              }
              yield* Effect.raceFirst(waitChildExitEffect(child), Effect.sleep(5_000))
              if (child.exitCode == null && child.signalCode == null) {
                try {
                  child.kill('SIGKILL')
                } catch {
                  // already gone
                }
              }
            }
          })
      )
      yield* requireBridgeEffect(home, processHandle)
    })
  )
}

function mainEffect(
  argv: readonly string[],
  env: NodeJS.ProcessEnv
): Effect.Effect<void, HostOperationFailure> {
  return Effect.scoped(
    Effect.gen(function* () {
      const [output, ...more] = argv
      if (
        env.CI !== 'true' ||
        env.GITHUB_ACTIONS !== 'true' ||
        env.RUNNER_ENVIRONMENT !== 'github-hosted' ||
        !env.RUNNER_TEMP ||
        !isAbsolute(env.RUNNER_TEMP) ||
        !output ||
        more.length
      )
        return yield* fail('A native disposable GitHub runner is required')
      const identity = yield* hostSync(() => readDispatch(env))
      yield* hostNative(() => verifyGitlabTag(identity))
      const proof = yield* hostNative(() => verifyGitlabAdmission(identity))
      const platform = yield* hostSync(() => releasePlatform(env.DESKTOP_PLATFORM))
      const version = identity.tag.slice(1)
      const dir = resolve(output)
      const legacy = JSON.parse(
        yield* hostNative(() => readFile('release-config.json', 'utf8'))
      ) as SmokeReleaseConfig
      const config = yield* hostSync(() => githubPreviewStageConfig(legacy, proof))
      const [installer, archive] = config.platforms[platform]!.map((name: string) =>
        join(dir, name.replaceAll('{tag}', identity.tag))
      )
      const renderer = platform.startsWith('linux-') ? 'cef' : 'native'
      const observed = yield* hostNative(() =>
        observeInstalledApp({
          env,
          platform,
          renderer,
          appName: config.appName,
          appId: config.appId,
          version,
          installer: installer!,
          archive: archive!,
          onStage: (stage: string) => console.log(`Native installer smoke: ${stage}`),
          expectedReads: config.offlineExpectedReads,
          offlinePolicy: config.offlinePolicy as never,
          sidecars: config.sidecars as never,
        })
      )
      if (!observed.evidence) return yield* fail('Missing measured native renderer evidence')

      const scratch = yield* Effect.acquireRelease(
        hostNative(() => mkdtemp(join(env.RUNNER_TEMP!, 'adea-native-preview-'))),
        (path) => hostNative(() => rm(path, { recursive: true, force: true })).pipe(Effect.ignore)
      )
      const stem = 'Adea-' + identity.tag + '-' + platform

      if (platform.startsWith('linux-')) {
        const deb = join(dir, stem + '.deb')
        const image = join(dir, stem + '.AppImage')
        const imageRoot = join(scratch, 'squashfs-root')
        const expectedArch = platform === 'linux-arm64' ? 'arm64' : 'amd64'
        if (
          (yield* toolEffect('dpkg-deb', ['-f', deb, 'Package'])) !== 'adea-desktop' ||
          (yield* toolEffect('dpkg-deb', ['-f', deb, 'Version'])) !== version ||
          (yield* toolEffect('dpkg-deb', ['-f', deb, 'Architecture'])) !== expectedArch
        )
          return yield* fail('DEB metadata differs from the native preview target')
        yield* toolEffect(image, ['--appimage-extract'], { cwd: scratch })
        yield* checkInstalledVersionEffect(
          join(imageRoot, 'usr/lib/adea-desktop/Resources'),
          version
        )
        yield* checkInstalledLauncherEffect(
          join(imageRoot, 'usr/lib/adea-desktop/bin/launcher'),
          archive!,
          env
        )
        yield* launchEffect(join(imageRoot, 'AppRun'), 'appimage', scratch, env)
        const previous = yield* hostCommandEffect('dpkg-query', ['-W', 'adea-desktop'], {
          capture: true,
        })
        if (previous.status !== 1)
          return yield* fail('A fresh hosted VM with no Adea installation is required')
        yield* Effect.gen(function* () {
          yield* toolEffect('sudo', ['dpkg', '--install', deb])
          yield* checkInstalledVersionEffect('/usr/lib/adea-desktop/Resources', version)
          yield* checkInstalledLauncherEffect('/usr/lib/adea-desktop/bin/launcher', archive!, env)
          yield* launchEffect('/usr/bin/adea-desktop', 'deb', scratch, env)
        }).pipe(
          Effect.ensuring(
            toolEffect('sudo', ['dpkg', '--purge', 'adea-desktop']).pipe(Effect.orDie)
          )
        )
      }

      if (platform === 'windows-x64') {
        const appData = env.LOCALAPPDATA
        if (!appData || !isAbsolute(appData))
          return yield* fail('Missing Windows app-data directory')
        const installed = join(appData, config.appId)
        const existing = yield* hostNative(() => lstat(installed)).pipe(
          Effect.orElseSucceed(() => null)
        )
        if (existing)
          return yield* fail('A fresh Windows hosted VM with no Adea installation is required')
        const executable = join(dir, stem + '-Setup.exe')
        if (!(yield* hostNative(() => lstat(executable))).isFile())
          return yield* fail('Missing native standalone Setup EXE')
        const home = join(scratch, 'standalone-data')
        yield* hostNative(() => mkdir(home, { mode: 0o700 }))
        // Standalone embeds the exact checked Setup; staging already verifies its embedded bytes.
        // Its native installer auto-launches after installation. Do not launch a second instance.
        const setupEnv = {
          ...(yield* launchEnvironmentEffect(env, home)),
          ELECTROBUN_INSTALLER_UI_AUTOCLOSE: '1',
        }
        const setup = yield* hostCommandEffect(executable, [], {
          cwd: scratch,
          capture: true,
          timeoutMs: 180_000,
          env: setupEnv,
        }).pipe(
          Effect.mapError(
            () => new HostOperationFailure(new Error('Native standalone Setup EXE did not install'))
          )
        )
        if (setup.status !== 0) return yield* fail('Native standalone Setup EXE did not install')
        const installedApp = yield* hostNative(() => realpath(join(installed, 'stable', 'app')))
        const installedRoot = yield* hostNative(() => realpath(installed))
        const rootRelative = relative(installedRoot, installedApp)
        if (!rootRelative || isAbsolute(rootRelative) || rootRelative.startsWith('..'))
          return yield* fail('Windows app escaped the expected native install root')
        yield* checkInstalledLauncherEffect(
          join(installedApp, 'bin', 'launcher.exe'),
          archive!,
          env
        )
        yield* checkInstalledVersionEffect(join(installedApp, 'Resources'), version)
        yield* requireBridgeEffect(home)
      }

      yield* Effect.sync(() =>
        console.log('Native preview installed identity and actual renderer handshake verified')
      )
    })
  )
}

export function main(
  argv: readonly string[] = process.argv.slice(2),
  env: NodeJS.ProcessEnv = process.env
): Promise<void> {
  return runHostMain(mainEffect(argv, env))
}
