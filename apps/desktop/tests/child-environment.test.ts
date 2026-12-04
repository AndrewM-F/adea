// What the shell's child processes inherit on Linux: never the launcher's CEF preload or the app's
// library folder, which made every child (gsettings, git, agents, Herdr Core's shells) load the
// CEF library or print an ld.so warning.
import { describe, expect, test } from 'bun:test'

import {
  cleanChildEnvironment,
  defaultSpawnEnvironment,
  dropAppLibraryEnvironment,
} from '../shell/src/child-environment'

const BIN = '/opt/Adea/bin'

describe('the launcher library environment', () => {
  test('drops the launcher preloads and the bin folder, keeping the rest', () => {
    const env: Record<string, string | undefined> = {
      LD_PRELOAD: './libcef.so:./libvk_swiftshader.so',
      LD_LIBRARY_PATH: BIN,
      PATH: '/usr/bin',
    }
    expect(dropAppLibraryEnvironment(env, BIN)).toEqual(['LD_PRELOAD', 'LD_LIBRARY_PATH'])
    expect(env).toEqual({ PATH: '/usr/bin' })
  })

  test("keeps the user's own entries", () => {
    const env: Record<string, string | undefined> = {
      LD_PRELOAD: '/usr/lib/libmine.so ./libcef.so /opt/Adea/bin/libvk_swiftshader.so',
      LD_LIBRARY_PATH: `/home/me/lib:${BIN}/:/opt/other`,
    }
    dropAppLibraryEnvironment(env, BIN)
    expect(env).toEqual({
      LD_PRELOAD: '/usr/lib/libmine.so',
      LD_LIBRARY_PATH: '/home/me/lib:/opt/other',
    })
  })

  test('a libcef the user preloads from elsewhere stays', () => {
    const env: Record<string, string | undefined> = { LD_PRELOAD: '/usr/lib/cef/libcef.so' }
    expect(dropAppLibraryEnvironment(env, BIN)).toEqual([])
    expect(env.LD_PRELOAD).toBe('/usr/lib/cef/libcef.so')
  })

  test('changes nothing off Linux', () => {
    expect(cleanChildEnvironment('darwin', `${BIN}/bun`)).toEqual([])
  })
})

describe('spawn defaults', () => {
  test('a spawn that names no environment gets the cleaned one, in both call shapes', () => {
    const calls: unknown[][] = []
    const host = {
      spawn: (...args: unknown[]) => calls.push(args),
      spawnSync: (...args: unknown[]) => calls.push(args),
    }
    const env = { PATH: '/usr/bin' }
    defaultSpawnEnvironment(host as never, () => env)
    host.spawn(['git', 'status'])
    host.spawnSync(['git', 'status'], { cwd: '/w' })
    host.spawn({ cmd: ['rg'], cwd: '/w' })
    host.spawn(['own'], { env: { A: '1' } })
    expect(calls).toEqual([
      [['git', 'status'], { env }],
      [['git', 'status'], { cwd: '/w', env }],
      [{ cmd: ['rg'], cwd: '/w', env }, undefined],
      [['own'], { env: { A: '1' } }],
    ])
  })

  test('a real child no longer sees the preload', async () => {
    // The launcher's shape: a relative preload in the native environment (missing here, so the
    // loader only warns), read back by a grandchild started with no environment of its own.
    const program = `
      const { dropAppLibraryEnvironment, defaultSpawnEnvironment } = require(${JSON.stringify(
        `${import.meta.dir}/../shell/src/child-environment.ts`
      )})
      dropAppLibraryEnvironment(process.env, process.cwd())
      defaultSpawnEnvironment(Bun, () => process.env)
      process.stdout.write(Bun.spawnSync(['sh', '-c', 'echo "[$LD_PRELOAD]"']).stdout.toString())`
    const child = Bun.spawn([process.execPath, '-e', program], {
      cwd: import.meta.dir,
      stdout: 'pipe',
      stderr: 'ignore',
      env: { ...process.env, LD_PRELOAD: './libcef.so' },
    })
    expect((await new Response(child.stdout).text()).trim()).toBe('[]')
  })
})
