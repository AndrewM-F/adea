// A launch that lands while the update helper swaps the app tree, run by the installed app's own
// runtime. This test owns the helper's liveness lock and launch gate, as a live helper does.
import { afterEach, expect, test } from 'bun:test'
import { chmod, copyFile, cp, link, mkdir, mkdtemp, realpath, rename, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'

import shellConfig from '../shell/electrobun.config'
import { PACKAGED_IDENTITY } from '../shell/src/update-launch'

const framework = join(
  dirname(Bun.resolveSync('@adea-ai/app-framework/package.json', resolve(import.meta.dir, '..'))),
  'dist/updates'
)
const { tryAcquireUpdateHelperLiveness, updateLaunchGatePath } = await import(
  join(framework, 'launch/update-launch-gate.js')
)
const { readPackagedReleaseConfig } = await import(
  join(framework, 'feed/packaged-release-config.js')
)

// Windows cannot rename a tree whose executable runs, so a launch cannot be overtaken there.
const supported = process.platform === 'linux' || process.platform === 'darwin'
const mac = process.platform === 'darwin'
const bin = mac ? 'Contents/MacOS' : 'bin'
const entry = join(mac ? 'Contents/Resources' : 'Resources', 'app/bun')
const roots: string[] = []

afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true })
})

async function installedApp() {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'adea-update-launch-')))
  roots.push(root)
  const target = join(root, mac ? 'Adea.app' : 'app')
  await mkdir(join(target, bin), { recursive: true })
  await mkdir(join(target, entry), { recursive: true })
  const bun = join(target, bin, 'bun')
  await link(process.execPath, bun).catch(() => copyFile(process.execPath, bun))
  const build = await Bun.build({
    entrypoints: [resolve(import.meta.dir, '../shell/src/update-launch.ts')],
    target: 'bun',
  })
  await Bun.write(join(target, entry, 'update-launch.js'), build.outputs[0]!)
  return { root, target, bun }
}

function launch(app: { root: string; target: string; bun: string }, waitMs: number) {
  const script = `
    const { settleUpdateLaunch } = await import(${JSON.stringify(join(app.target, entry, 'update-launch.js'))})
    await Bun.write(${JSON.stringify(join(app.root, 'started'))}, '1')
    const lines = []
    const outcome = await settleUpdateLaunch({
      entryDirectory: ${JSON.stringify(join(app.target, entry))},
      stateDirectory: ${JSON.stringify(app.root)},
      waitMs: ${waitMs},
      log: (line) => lines.push(line),
    })
    console.log(JSON.stringify({ outcome, lines }))
  `
  const child = Bun.spawn([app.bun, '-e', script], {
    cwd: app.root,
    stdout: 'pipe',
    stderr: 'inherit',
  })
  const report = new Response(child.stdout).json() as Promise<{ outcome: string; lines: string[] }>
  return { child, report }
}

async function until(path: string) {
  for (let i = 0; i < 500; i++) {
    if (await Bun.file(path).exists()) return
    await Bun.sleep(10)
  }
  throw new Error(`${basename(path)} never appeared`)
}

const publishGate = (target: string) =>
  Bun.write(
    updateLaunchGatePath(target),
    JSON.stringify({
      schema: 1,
      generation: 'a131d27d-4529-4c50-8d88-39ae7fcad210',
      version: '9.0.0',
      owner: 'b131d27d-4529-4c50-8d88-39ae7fcad211',
    })
  )

test.skipIf(!supported)('a launch with no update in progress starts at once', async () => {
  const app = await installedApp()
  expect(await launch(app, 20_000).report).toEqual({ outcome: 'start', lines: [] })
})

test.skipIf(!supported)(
  'a launch the update overtakes hands over to the installed app',
  async () => {
    const app = await installedApp()
    const helper = await tryAcquireUpdateHelperLiveness(app.target)
    try {
      await publishGate(app.target)
      const { child, report } = launch(app, 20_000)
      await until(join(app.root, 'started'))
      await Bun.sleep(200)
      // The old shell must not go on while the helper owns the tree.
      expect(child.exitCode).toBeNull()

      const next = join(app.root, 'next')
      const relaunched = join(app.root, 'relaunched')
      await mkdir(join(next, bin), { recursive: true })
      await mkdir(join(next, entry), { recursive: true })
      await Bun.write(join(next, bin, 'launcher'), `#!/bin/sh\necho started > '${relaunched}'\n`)
      await chmod(join(next, bin, 'launcher'), 0o755)
      const retired = join(app.root, `.${basename(app.target)}.framework-retired-old`)
      await mkdir(retired)
      await rename(app.target, join(retired, 'tree'))
      await rename(next, app.target)
      await rm(updateLaunchGatePath(app.target))
      await helper.release()

      expect((await report).outcome).toBe('exit')
      await until(relaunched)
    } finally {
      await helper.release()
    }
  },
  15_000
)

test.skipIf(!supported)(
  'a killed helper’s gate is read with the shipped release trust',
  async () => {
    const app = await installedApp()
    const source = shellConfig.build.copy['../release-config.json']
    expect(source).toBe('release-config.json')
    await cp(
      resolve(import.meta.dir, '../release-config.json'),
      join(app.target, entry, '..', source)
    )
    expect(
      await readPackagedReleaseConfig(join(app.target, entry), PACKAGED_IDENTITY)
    ).toMatchObject({
      appId: 'dev.adea.desktop',
      releaseFeed: { app: 'adea' },
    })
    // No journal matches this gate, so recovery refuses it, and the app still starts.
    await publishGate(app.target)
    expect(await launch(app, 0).report).toEqual({
      outcome: 'start',
      lines: ['update launch gate recovery: unreconciled'],
    })
  }
)

test('the shell settles an update before it reads its app tree or opens anything', async () => {
  const source = await Bun.file(resolve(import.meta.dir, '../shell/src/bun/index.ts')).text()
  const settle = source.indexOf('await settleUpdateLaunch({')
  // Electrobun's `process.exit` returns while the app quits, so an overtaken launch also stops here.
  const halt = source.indexOf('await new Promise<never>(() => {})', settle)
  expect(settle).toBeGreaterThan(0)
  expect(halt).toBeGreaterThan(settle)
  for (const later of [
    'const CLIENT_ROOT =',
    'installStandardApplicationMenu({',
    'await resolveBootCredentialStore(',
    'Bun.serve<SocketData>(',
    'new BrowserWindow(',
    'createShippingUpdater()',
  ]) {
    const at = source.indexOf(later)
    expect(at, later).toBeGreaterThan(halt)
  }
})
