// Running an installed app's background process (sidecar) with the real spawn: no process is left
// behind, the owner's changes reach it, and agents get one server per app.
import { afterEach, describe, expect, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, parse } from 'node:path'

import { createAppPackagesHost } from '../shell/src/app-packages/host'
import { importLoginShellPath } from '../shell/src/dev-runtime/discovery/login-path'

type HostOptions = Parameters<typeof createAppPackagesHost>[0]

const cleanups: (() => void)[] = []
afterEach(() => {
  for (const cleanup of cleanups.splice(0).toReversed()) cleanup()
})

function folder(): string {
  const dir = mkdtempSync(join(tmpdir(), 'adea-sidecar-'))
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

function memoryVault() {
  const values = new Map<string, Buffer>()
  return {
    get: (service: string, account: string) => values.get(`${service}/${account}`) ?? null,
    set: (service: string, account: string, value: Buffer) =>
      void values.set(`${service}/${account}`, value),
    delete: (service: string, account: string) => void values.delete(`${service}/${account}`),
  } as unknown as HostOptions['vault']
}

function createHost(options: Partial<HostOptions> = {}) {
  const host = createAppPackagesHost({
    root: join(folder(), 'apps'),
    releaseBase: 'https://releases.example.dev/',
    vault: memoryVault(),
    adeaVersion: '99.0.0',
    builtInSources: [],
    sidecarSandbox: null,
    policyPath: null,
    ...options,
  })
  cleanups.push(() => void host.terminateOnExit(true))
  return host
}

const ID = 'dev.example.helper'

/** Installs the owner's own app whose sidecar runs `script`. */
async function installApp(
  host: ReturnType<typeof createHost>,
  script: string,
  manifest: Record<string, unknown> = {},
  scope: 'app' | 'project' = 'app'
) {
  const dir = folder()
  const permissions = (manifest.permissions as string[] | undefined) ?? []
  writeFileSync(join(dir, 'main.js'), 'export default {}\n')
  writeFileSync(join(dir, 'sidecar.js'), script)
  writeFileSync(
    join(dir, 'adea-app.json'),
    JSON.stringify({
      schema: 'adea.app/v1',
      id: ID,
      version: '1.0.0',
      name: 'Helper',
      publisher: 'Example',
      description: 'A helper',
      kind: 'module',
      sdk: 1,
      module: { entry: 'main.js' },
      sidecar: { command: ['sidecar.js'], runtime: 'bun', scope },
      minAdea: '0.1.0',
      ...manifest,
      permissions,
    })
  )
  const staged = await host.stageFolder(dir)
  await host.installStaged(staged.token, permissions as never)
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

async function gone(pid: number, ms: number): Promise<boolean> {
  const end = Date.now() + ms
  while (alive(pid) && Date.now() < end) await Bun.sleep(25)
  return !alive(pid)
}

function pidOf(state: { status: string; info?: Readonly<Record<string, unknown>> }): number {
  expect(state.status).toBe('running')
  const pid = state.info!.pid as number
  cleanups.push(() => {
    if (alive(pid)) process.kill(pid, 'SIGKILL')
  })
  return pid
}

const READY = `console.log(JSON.stringify({ pid: process.pid, args: process.argv.slice(2), secret: process.env.ADEA_APP_SECRET_API_KEY ?? null }))\n`
const STAYS = `setInterval(() => {}, 1000)\n`

describe('stopping a helper', () => {
  test('one that ignores being asked and terminated is killed', async () => {
    const host = createHost()
    await installApp(host, `process.on('SIGTERM', () => {})\n${READY}${STAYS}`)
    const pid = pidOf(await host.startSidecar(ID))
    host.stopSidecar(ID)
    expect(await gone(pid, 9_000)).toBe(true)
  }, 15_000)

  test('quitting waits for one that never reads its stdin', async () => {
    const host = createHost()
    await installApp(host, `${READY}${STAYS}`)
    const pid = pidOf(await host.startSidecar(ID))
    await host.terminateOnExit()
    expect(alive(pid)).toBe(false)
  }, 15_000)

  test('a quit that can’t wait ends one that was already asked to stop', async () => {
    const host = createHost()
    await installApp(host, `${READY}${STAYS}`)
    const pid = pidOf(await host.startSidecar(ID))
    host.stopSidecar(ID)
    const asked = Date.now()
    await host.terminateOnExit(true)
    expect(alive(pid)).toBe(false)
    expect(Date.now() - asked).toBeLessThan(2_500)
  })
})

test('a helper started while an update waits for the old one does not outlive the update', async () => {
  const started: { stopped: boolean; exit: () => void }[] = []
  const host = createHost({
    spawn: () => {
      const { promise, resolve } = Promise.withResolvers<void>()
      const helper = { stopped: false, exit: resolve }
      started.push(helper)
      return {
        process: { stop: () => void (helper.stopped = true), exited: promise },
        firstLine: Promise.resolve('{}'),
      }
    },
  })
  await installApp(host, READY, { permissions: ['project-files'] })
  await host.startSidecar(ID)
  const update = installApp(host, READY, { version: '2.0.0' })
  while (!started[0]!.stopped) await Bun.sleep(1)
  // The app's open view asks for its helper: this one still has the old version's permissions.
  await host.startSidecar(ID)
  started[0]!.exit()
  await update
  expect(started[1]!.stopped).toBe(true)
  await host.startSidecar(ID)
  expect(started).toHaveLength(3)
  for (const helper of started) helper.exit()
})

describe('a helper per project', () => {
  const PROJECT = { permissions: ['project-files', 'mcp-server'] }
  const OFFER = `console.log(JSON.stringify({
    pid: process.pid,
    secret: process.env.ADEA_APP_SECRET_API_KEY ?? null,
    stdio: { command: 'server', args: process.argv.slice(2) },
  }))\n${STAYS}`

  function twoProjects() {
    const outer = folder()
    const inner = join(outer, 'packages', 'inner')
    mkdirSync(inner, { recursive: true })
    const roots: Record<string, string> = { outer, inner }
    const host = createHost({ resolveProjectRoot: (id) => roots[id] })
    return { host, outer, inner }
  }

  test('a changed secret reaches every project’s helper, not only the one restarted', async () => {
    const { host } = twoProjects()
    await installApp(host, OFFER, PROJECT, 'project')
    host.secrets.set(ID, 'apiKey', 'old')
    const first = await host.startSidecar(ID, 'outer')
    pidOf(first)
    const before = pidOf(await host.startSidecar(ID, 'inner'))
    host.secrets.set(ID, 'apiKey', 'new')
    pidOf(await host.restartSidecar(ID, 'outer'))
    const other = await host.startSidecar(ID, 'inner')
    pidOf(other)
    expect(other).toMatchObject({ info: { secret: 'new' } })
    expect(await gone(before, 5_000)).toBe(true)
    // Nothing changed since: the same one answers.
    expect(await host.startSidecar(ID, 'inner')).toBe(other)
  }, 15_000)

  test('a session in a project inside another one gets that project’s server only', async () => {
    const { host, outer, inner } = twoProjects()
    await installApp(host, OFFER, PROJECT, 'project')
    pidOf(await host.startSidecar(ID, 'inner'))
    pidOf(await host.startSidecar(ID, 'outer'))
    const servers = async (cwd: string) =>
      (await host.mcpServers(cwd)).map((server) => [server.name, server.args])
    expect(await servers(join(inner, 'src'))).toEqual([['dev-example-helper', ['--root', inner]]])
    expect(await servers(outer)).toEqual([['dev-example-helper', ['--root', outer]]])
  })

  test('a session in a project that is a whole drive gets its server', async () => {
    const drive = parse(process.cwd()).root
    const host = createHost({ resolveProjectRoot: () => drive })
    await installApp(host, OFFER, PROJECT, 'project')
    pidOf(await host.startSidecar(ID, 'drive'))
    expect(await host.mcpServers(folder())).toHaveLength(1)
    expect(await host.mcpServers(drive)).toHaveLength(1)
  })

  test('a session in a git worktree gets a server of its own, on the worktree', async () => {
    const main = realpathSync(folder())
    const git = (...args: string[]) =>
      execFileSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@example.dev', ...args], {
        cwd: main,
        stdio: 'ignore',
      })
    git('init')
    mkdirSync(join(main, 'site'))
    writeFileSync(join(main, 'site', 'page.md'), 'page')
    git('add', '.')
    git('commit', '-m', 'first')
    const beside = join(realpathSync(folder()), 'fix')
    const within = join(main, '.adea', 'worktrees', 'fix-2')
    git('worktree', 'add', beside, '-b', 'fix')
    git('worktree', 'add', within, '-b', 'fix-2')
    const site = join(main, 'site')
    const roots: Record<string, string> = { main, site }
    const host = createHost({ resolveProjectRoot: (id) => roots[id] })
    await installApp(host, OFFER, PROJECT, 'project')
    const servers = async (cwd: string) =>
      (await host.mcpServers(cwd)).map((server) => server.args.at(-1))

    // Nothing runs for the project, so nothing starts for its worktree.
    expect(await servers(beside)).toEqual([])
    pidOf(await host.startSidecar(ID, 'main'))
    expect(await servers(main)).toEqual([main])
    expect(await servers(beside)).toEqual([beside])
    expect(await servers(within)).toEqual([within])
    expect(await servers(main)).toEqual([main])
    // A project that is a folder of the repository has that folder in the worktree.
    pidOf(await host.startSidecar(ID, 'site'))
    expect(await servers(join(beside, 'site'))).toEqual([join(beside, 'site')])
    // A folder that only says it is a worktree gets none.
    const fake = folder()
    writeFileSync(join(fake, '.git'), `gitdir: ${join(main, '.git', 'worktrees', 'fix')}\n`)
    expect(await servers(fake)).toEqual([])
  }, 20_000)
})

test('a helper without the sandbox keeps where every tool it can read is set up', async () => {
  const seen: Record<string, string>[] = []
  const host = createHost({
    env: { PATH: '/bin', KUBECONFIG: '/work/kube.yml', DOCKER_CONTEXT: 'work', GITHUB_TOKEN: 'x' },
    spawn: (_argv, options) => {
      seen.push(options.env)
      return {
        process: { stop: () => undefined, exited: new Promise(() => undefined) },
        firstLine: Promise.resolve('{}'),
      }
    },
  })
  await installApp(host, '')
  await host.startSidecar(ID)
  expect(seen[0]).toMatchObject({ KUBECONFIG: '/work/kube.yml', DOCKER_CONTEXT: 'work' })
  expect(seen[0]).not.toHaveProperty('GITHUB_TOKEN')
})

test('a helper started as ADEA opens waits for the PATH of a slow login shell', async () => {
  const env: Record<string, string | undefined> = { PATH: '/usr/bin:/bin' }
  const slowShell = () =>
    new Promise<string>((resolve) => setTimeout(resolve, 100, '/opt/homebrew/bin:/usr/bin'))
  const paths: (string | undefined)[] = []
  const host = createHost({
    env,
    envReady: importLoginShellPath(env, slowShell),
    spawn: (_argv, options) => {
      paths.push(options.env.PATH)
      return {
        process: { stop: () => undefined, exited: new Promise(() => undefined) },
        firstLine: Promise.resolve('{}'),
      }
    },
  })
  await installApp(host, '')
  await host.startSidecar(ID)
  expect(paths).toEqual(['/usr/bin:/bin:/opt/homebrew/bin'])
})

test('a secret may be as long on Windows as elsewhere', async () => {
  const host = createHost({ platform: 'win32' })
  await installApp(host, READY)
  expect(() => host.secrets.set(ID, 'apiKey', 'ü'.repeat(8_193))).toThrow('secret_value_too_large')
  host.secrets.set(ID, 'apiKey', 'ü'.repeat(8_192))
  expect(host.secrets.keys(ID)).toEqual(['apiKey'])
})

async function removed(path: string): Promise<boolean> {
  const end = Date.now() + 3_000
  while (existsSync(path) && Date.now() < end) await Bun.sleep(25)
  return !existsSync(path)
}

test('a credential store that doesn’t answer leaves the App Library open', () => {
  const refuse = () => {
    throw new Error('refused')
  }
  const host = createHost({
    vault: { get: refuse, set: refuse, delete: refuse },
    builtInSources: [
      {
        id: 'team',
        name: 'Team',
        kind: 'private',
        catalogUrl: 'https://apps.example.dev/catalog.json',
        auth: 'bearer',
        keys: [],
      },
    ],
  })
  expect(host.state().sources).toMatchObject([{ id: 'team', status: 'needs_token' }])
})

describe('uninstalling with the data', () => {
  test('a helper that saves as it stops does not bring the data back', async () => {
    const root = join(folder(), 'apps')
    const host = createHost({ root })
    await installApp(
      host,
      `import { mkdirSync, writeFileSync } from 'node:fs'
      const dir = process.env.ADEA_APP_DATA_DIR
      ${READY}
      for await (const _ of process.stdin) {}
      mkdirSync(dir, { recursive: true })
      writeFileSync(dir + '/state.json', '{}')
      writeFileSync(dir + '/../../saved', '')
      process.exit(0)`
    )
    const pid = pidOf(await host.startSidecar(ID))
    host.uninstall(ID, false)
    expect(await gone(pid, 5_000)).toBe(true)
    expect(existsSync(join(root, 'saved'))).toBe(true)
    expect(await removed(join(root, 'data', ID))).toBe(true)
  })

  test('its sandboxed helper’s downloads go too', async () => {
    const root = join(folder(), 'apps')
    const host = createHost({ root, sidecarSandbox: undefined })
    await installApp(host, READY)
    const cache = join(root, '.sandbox', 'cache', ID)
    mkdirSync(join(cache, 'npm'), { recursive: true })
    host.uninstall(ID, true)
    expect(existsSync(cache)).toBe(true)
    await installApp(host, READY)
    host.uninstall(ID, false)
    expect(await removed(cache)).toBe(true)
  })
})
