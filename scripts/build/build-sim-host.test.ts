import { expect, test } from 'bun:test'
import { copyFile, mkdir, mkdtemp, rm, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { createRequire } from 'node:module'
import { buildSimHost } from './build-sim-host.ts'

test('dedicated Worker builds for workerd and Wrangler and fails closed without bindings', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'sim-host-build-'))
  try {
    const home = join(dir, 'home')
    await mkdir(home)
    const outputDir = join(dir, 'dist-sim-host')
    await mkdir(outputDir)
    const build = Bun.spawnSync([process.execPath, 'scripts/build/build-sim-host.ts', outputDir], {
      stdout: 'pipe',
      stderr: 'pipe',
    })
    expect(build.exitCode).toBe(0)
    if (build.exitCode !== 0) throw new Error(build.stderr.toString())
    const workerPath = join(outputDir, 'sim-host-deployment.js')
    const worker = await import(pathToFileURL(workerPath).href)
    const response = await worker.default.fetch(new Request('https://sim.example/frame'), {})
    expect(response.status).toBe(503)
    expect(await response.json()).toEqual({ error: 'not_configured' })

    // Run the exact emitted module in workerd, not only Bun. The manifest API is from the
    // workspace's pinned Miniflare 5; there are no bindings or external service connections.
    const requireWeb = createRequire(join(process.cwd(), 'apps/web/package.json'))
    const { Miniflare } = await import(requireWeb.resolve('miniflare'))
    const contents = await Bun.file(workerPath).text()
    const runtime = new Miniflare({
      workers: [
        {
          config: {
            name: 'sim-smoke',
            compatibilityDate: '2026-08-01',
            compatibilityFlags: ['nodejs_compat'],
            manifest: {
              mainModule: 'worker.js',
              modulesRoot: '/',
              modules: { 'worker.js': { type: 'esm', contents } },
            },
          },
        },
      ],
    })
    try {
      const instance = await runtime.getWorker('sim-smoke')
      const result = await instance.fetch('https://sim.example/frame')
      expect(result.status).toBe(503)
      expect(await result.json()).toEqual({ error: 'not_configured' })
      expect(result.headers.get('cache-control')).toBe('private, no-store')
    } finally {
      await runtime.dispose()
    }

    // Exercise the checked-in Wrangler config against the same emitted artifact. Wrangler's
    // dry-run compiles the configured entry but does not upload it or need Cloudflare auth.
    // Keep its cache/config/dependencies local to this disposable directory.
    const configPath = join(dir, 'sim-host.wrangler.jsonc')
    await copyFile(join(process.cwd(), 'apps/web/sim-host.wrangler.jsonc'), configPath)
    await symlink(join(process.cwd(), 'node_modules'), join(dir, 'node_modules'), 'dir')
    // Bun may hoist Wrangler to the workspace root without creating an app-local .bin shim.
    // Resolve the app's declared package entry from its manifest so this test covers that layout.
    const hoistedRoot = join(dir, 'hoisted-workspace')
    const hoistedWeb = join(hoistedRoot, 'apps/web')
    await mkdir(hoistedWeb, { recursive: true })
    await copyFile(join(process.cwd(), 'apps/web/package.json'), join(hoistedWeb, 'package.json'))
    const hoistedNodeModules = join(hoistedRoot, 'node_modules')
    await mkdir(hoistedNodeModules)
    const wranglerPackagePath = requireWeb.resolve('wrangler/package.json')
    await symlink(dirname(wranglerPackagePath), join(hoistedNodeModules, 'wrangler'), 'dir')
    const requireHoistedWeb = createRequire(join(hoistedWeb, 'package.json'))
    expect(await Bun.file(join(hoistedWeb, 'node_modules/.bin/wrangler')).exists()).toBe(false)
    const wranglerEntry = requireHoistedWeb.resolve('wrangler')
    expect(await Bun.file(wranglerEntry).exists()).toBe(true)
    const wrangler = Bun.spawnSync(
      [process.execPath, wranglerEntry, 'deploy', '--dry-run', '--config', configPath],
      {
        cwd: dir,
        stdout: 'pipe',
        stderr: 'pipe',
        timeout: 30_000,
        env: {
          PATH: process.env.PATH ?? '',
          // Wrangler must not read the operator's Cloudflare credentials or config.
          HOME: home,
          CI: 'true',
          WRANGLER_LOG_PATH: dir,
          WRANGLER_WRITE_LOGS: 'false',
          WRANGLER_SEND_METRICS: 'false',
          WRANGLER_SEND_ERROR_REPORTS: 'false',
        },
      }
    )
    const wranglerOutput = `${wrangler.stdout.toString()}\n${wrangler.stderr.toString()}`
    expect(wrangler.exitCode, wranglerOutput).toBe(0)
    expect(wranglerOutput).toContain('No bindings found.')
    expect(wranglerOutput).toContain('--dry-run: exiting now.')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
  // A build, a workerd start and a Wrangler dry run (itself allowed 30 seconds): Bun's 5-second
  // default is shorter than the work, so a loaded machine timed the case out before it finished.
}, 60_000)


test('the host build links the emitted frame and rejects a missing output directory', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'sim-host-build-'))
  try {
    const out = join(dir, 'dist-sim-host')
    await expect(buildSimHost(undefined)).rejects.toThrow('Pass an output directory')
    await buildSimHost(out)
    const worker = await import(pathToFileURL(join(out, 'sim-host-deployment.js')).href)
    const response = await worker.default.fetch(new Request('https://sim.example/frame'), {})
    expect(response.status).toBe(503)
    expect(response.headers.get('cache-control')).toBe('private, no-store')
    expect(await response.json()).toEqual({ error: 'not_configured' })
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}, 30_000)
