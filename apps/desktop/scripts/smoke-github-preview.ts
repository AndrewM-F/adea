// This observes private candidate bytes; it never authorizes release or asserts OS trust.
import { spawnSync } from 'node:child_process'
import { lstat, mkdir, mkdtemp, readFile, realpath, rm } from 'node:fs/promises'
import { isAbsolute, join, relative, resolve } from 'node:path'
import { observeInstalledApp } from '@adea-ai/app-framework/installer-observation'
import { releasePlatform } from '@adea-ai/app-framework/release-steps'
import {
  readDispatch,
  verifyGitlabAdmission,
  verifyGitlabTag,
} from '../../../scripts/release/hosted-desktop-evidence.mjs'
import { githubPreviewStageConfig } from './github-release-config.mjs'

const env = process.env
const [output, ...more] = process.argv.slice(2)
if (
  env.CI !== 'true' ||
  env.GITHUB_ACTIONS !== 'true' ||
  env.RUNNER_ENVIRONMENT !== 'github-hosted' ||
  !env.RUNNER_TEMP ||
  !isAbsolute(env.RUNNER_TEMP) ||
  !output ||
  more.length
)
  throw new Error('A native disposable GitHub runner is required')
const identity = readDispatch(env)
await verifyGitlabTag(identity)
const proof = await verifyGitlabAdmission(identity)
const platform = releasePlatform(env.DESKTOP_PLATFORM)
const version = identity.tag.slice(1)
const dir = resolve(output)
const config = githubPreviewStageConfig(
  JSON.parse(await readFile('release-config.json', 'utf8')),
  proof
)
const [installer, archive] = config.platforms[platform].map((name: string) =>
  join(dir, name.replaceAll('{tag}', identity.tag))
)
const renderer = platform.startsWith('linux-') ? 'cef' : 'native'
const observed = await observeInstalledApp({
  env,
  platform,
  renderer,
  appName: config.appName,
  appId: config.appId,
  version,
  installer,
  archive,
  onStage: (stage) => console.log(`Native installer smoke: ${stage}`),
  expectedReads: config.offlineExpectedReads,
  offlinePolicy: config.offlinePolicy,
  sidecars: config.sidecars,
})
if (!observed.evidence) throw new Error('Missing measured native renderer evidence')

const scratch = await mkdtemp(join(env.RUNNER_TEMP, 'adea-native-preview-'))
const stem = 'Adea-' + identity.tag + '-' + platform

function tool(
  program: string,
  args: string[],
  opts: { cwd?: string; env?: NodeJS.ProcessEnv } = {}
) {
  const result = spawnSync(program, args, { ...opts, timeout: 180_000, encoding: 'utf8' })
  if (result.error || result.status !== 0)
    throw new Error('Native preview command failed: ' + program)
  return result.stdout.trim()
}

async function checkInstalledLauncher(installed: string) {
  if (!(await lstat(installed)).isFile()) throw new Error('Missing regular installed launcher')
  const windows = process.platform === 'win32'
  const root = env.SystemRoot
  if (windows && (!root || !isAbsolute(root))) throw new Error('Missing Windows system directory')
  const tar = windows ? join(root!, 'System32', 'tar.exe') : '/usr/bin/tar'
  const child = Bun.spawn(
    [tar, '-xOf', archive, 'Adea/bin/' + (windows ? 'launcher.exe' : 'launcher')],
    {
      stdout: 'pipe',
      stderr: 'ignore',
    }
  )
  const hash = new Bun.CryptoHasher('sha256')
  for await (const bytes of child.stdout) hash.update(bytes)
  const installedHash = new Bun.CryptoHasher('sha256')
  for await (const bytes of Bun.file(installed).stream()) installedHash.update(bytes)
  if ((await child.exited) !== 0 || hash.digest('hex') !== installedHash.digest('hex'))
    throw new Error('Installed launcher differs from the exact staged updater archive')
}

async function checkInstalledVersion(resourceRoot: string) {
  const filename = join(resourceRoot, 'version.json')
  const info = await lstat(filename)
  if (!info.isFile() || info.size < 1 || info.size > 65_536)
    throw new Error('Missing regular installed version metadata')
  const data = JSON.parse(await readFile(filename, 'utf8'))
  if (data.version !== version)
    throw new Error('Installed version does not match exact preview tag')
}

async function requireBridge(profile: string, child?: ReturnType<typeof Bun.spawn>) {
  const path = join(profile, 'logs', 'shell.log')
  const deadline = Date.now() + 120_000
  while (Date.now() < deadline) {
    if (child?.exitCode != null)
      throw new Error('Installed application exited before renderer readiness')
    const log = await readFile(path, 'utf8').catch(() => '')
    if (/^.*desktop shell: startup renderer-bridge-ready \d+ms/m.test(log)) return
    await Bun.sleep(500)
  }
  throw new Error('No real renderer bridge handshake from the installed candidate')
}

function launchEnvironment(home: string) {
  const probe = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response(null) })
  const port = String(probe.port)
  probe.stop()
  return { ...env, ADEA_DATA_DIR: home, ADEA_SHELL_PORT: port, ADEA_STARTUP_TRACE: '1' }
}

async function launch(file: string, label: string) {
  const home = join(scratch, label)
  await mkdir(home, { mode: 0o700 })
  const isolated = {
    ...launchEnvironment(home),
    HOME: home,
    XDG_DATA_HOME: join(home, 'data'),
    XDG_CONFIG_HOME: join(home, 'config'),
    XDG_CACHE_HOME: join(home, 'cache'),
    XDG_STATE_HOME: join(home, 'state'),
  }
  const processHandle = Bun.spawn([file], { env: isolated, stdout: 'ignore', stderr: 'ignore' })
  try {
    await requireBridge(home, processHandle)
  } finally {
    processHandle.kill()
    await Promise.race([processHandle.exited, Bun.sleep(5000)])
    if (processHandle.exitCode == null) processHandle.kill('SIGKILL')
  }
}

async function verifyLinuxPackages() {
  const deb = join(dir, stem + '.deb')
  const image = join(dir, stem + '.AppImage')
  const imageRoot = join(scratch, 'squashfs-root')
  const expectedArch = platform === 'linux-arm64' ? 'arm64' : 'amd64'
  if (
    tool('dpkg-deb', ['-f', deb, 'Package']) !== 'adea-desktop' ||
    tool('dpkg-deb', ['-f', deb, 'Version']) !== version ||
    tool('dpkg-deb', ['-f', deb, 'Architecture']) !== expectedArch
  )
    throw new Error('DEB metadata differs from the native preview target')
  tool(image, ['--appimage-extract'], { cwd: scratch })
  await checkInstalledVersion(join(imageRoot, 'usr/lib/adea-desktop/Resources'))
  await checkInstalledLauncher(join(imageRoot, 'usr/lib/adea-desktop/bin/launcher'))
  await launch(join(imageRoot, 'AppRun'), 'appimage')
  const previous = spawnSync('dpkg-query', ['-W', 'adea-desktop'], { stdio: 'ignore' })
  if (previous.status !== 1)
    throw new Error('A fresh hosted VM with no Adea installation is required')
  try {
    tool('sudo', ['dpkg', '--install', deb])
    await checkInstalledVersion('/usr/lib/adea-desktop/Resources')
    await checkInstalledLauncher('/usr/lib/adea-desktop/bin/launcher')
    await launch('/usr/bin/adea-desktop', 'deb')
  } finally {
    tool('sudo', ['dpkg', '--purge', 'adea-desktop'])
  }
}

async function verifyWindowsStandalone() {
  const appData = env.LOCALAPPDATA
  if (!appData || !isAbsolute(appData)) throw new Error('Missing Windows app-data directory')
  const installed = join(appData, config.appId)
  if (await lstat(installed).catch(() => null))
    throw new Error('A fresh Windows hosted VM with no Adea installation is required')
  const executable = join(dir, stem + '-Setup.exe')
  if (!(await lstat(executable)).isFile()) throw new Error('Missing native standalone Setup EXE')
  const home = join(scratch, 'standalone-data')
  await mkdir(home, { mode: 0o700 })
  // Standalone embeds the exact checked Setup; staging already verifies its embedded bytes.
  // Its native installer auto-launches after installation. Do not launch a second instance.
  const setup = spawnSync(executable, [], {
    cwd: scratch,
    stdio: 'ignore',
    timeout: 180_000,
    env: { ...launchEnvironment(home), ELECTROBUN_INSTALLER_UI_AUTOCLOSE: '1' },
  })
  if (setup.error || setup.status !== 0)
    throw new Error('Native standalone Setup EXE did not install')
  const installedApp = await realpath(join(installed, 'stable', 'app'))
  const rootRelative = relative(await realpath(installed), installedApp)
  if (!rootRelative || isAbsolute(rootRelative) || rootRelative.startsWith('..'))
    throw new Error('Windows app escaped the expected native install root')
  await checkInstalledLauncher(join(installedApp, 'bin', 'launcher.exe'))
  await checkInstalledVersion(join(installedApp, 'Resources'))
  await requireBridge(home)
}

try {
  if (platform.startsWith('linux-')) await verifyLinuxPackages()
  if (platform === 'windows-x64') await verifyWindowsStandalone()
  console.log('Native preview installed identity and actual renderer handshake verified')
} finally {
  await rm(scratch, { recursive: true, force: true })
}
