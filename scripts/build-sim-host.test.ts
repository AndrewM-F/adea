import { expect, test } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { createRequire } from 'node:module'

test('dedicated bundle embeds its bootstrap and fails closed without bindings', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'sim-host-build-'))
  try {
    const build = Bun.spawnSync([process.execPath, 'scripts/build-sim-host.ts', dir], {
      stdout: 'pipe',
      stderr: 'pipe',
    })
    expect(build.exitCode).toBe(0)
    if (build.exitCode !== 0) throw new Error(build.stderr.toString())
    const worker = await import(pathToFileURL(join(dir, 'sim-host-deployment.js')).href)
    const response = await worker.default.fetch(new Request('https://sim.example/frame'), {})
    expect(response.status).toBe(503)
    expect(await response.json()).toEqual({ error: 'not_configured' })

    // Run the exact emitted module in workerd, not only Bun. The manifest API is from the
    // workspace's pinned Miniflare 5; there are no bindings or external service connections.
    const requireWeb = createRequire(join(process.cwd(), 'apps/web/package.json'))
    const { Miniflare } = await import(requireWeb.resolve('miniflare'))
    const contents = await Bun.file(join(dir, 'sim-host-deployment.js')).text()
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
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
