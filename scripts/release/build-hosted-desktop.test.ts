import { expect, test } from 'bun:test'
import { mkdir, mkdtemp, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const script = fileURLToPath(new URL('./build-hosted-desktop.sh', import.meta.url))

test.skipIf(process.platform === 'win32')(
  'creates fresh hosted output without requesting POSIX permissions on Windows',
  async () => {
    const root = await mkdtemp(join(tmpdir(), 'adea-hosted-output-'))
    const bin = join(root, 'bin')
    const output = join(root, 'desktop-hosted-output')
    await mkdir(bin)
    const stub = (name: string, body: string) =>
      writeFile(join(bin, name), '#!/bin/bash\nset -eu\n' + body + '\n', { mode: 0o700 })
    try {
      await stub('git', 'printf "%s\\n" "$FIXTURE_ROOT"')
      await stub('uname', 'if [[ "$1" == -s ]]; then echo "$FIXTURE_OS"; else echo x86_64; fi')
      await stub('bun', 'if [[ "$1" == install ]]; then exit 74; fi')
      await stub(
        'mkdir',
        'if [[ "$FIXTURE_OS" == MINGW64_NT* && "$1" == -m ]]; then exit 75; fi\n' +
          'exec "$REAL_MKDIR" "$@"'
      )
      const run = (platform: string, os: string) =>
        Bun.spawnSync(['bash', script], {
          env: {
            PATH: bin + delimiter + process.env.PATH,
            DESKTOP_PLATFORM: platform,
            FIXTURE_ROOT: root,
            FIXTURE_OS: os,
            REAL_MKDIR: Bun.which('mkdir') ?? undefined,
          },
        })

      const windows = run('windows-x64', 'MINGW64_NT-10.0')
      expect(windows.exitCode).toBe(74)
      expect((await stat(output)).isDirectory()).toBe(true)
      expect(run('windows-x64', 'MINGW64_NT-10.0').stderr.toString()).toContain(
        'Output must be new'
      )

      await rm(output, { recursive: true })
      expect(run('linux-x64', 'Linux').exitCode).toBe(74)
      expect((await stat(output)).mode & 0o777).toBe(0o700)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  }
)

test.skipIf(process.platform === 'win32')(
  'splits staging from the smoke and seal so Windows can sign in between, and keeps signing credentials out',
  async () => {
    const root = await mkdtemp(join(tmpdir(), 'adea-hosted-phase-'))
    const bin = join(root, 'bin')
    const output = join(root, 'desktop-hosted-output')
    await mkdir(bin)
    const stub = (name: string, body: string) =>
      writeFile(join(bin, name), '#!/bin/bash\nset -eu\n' + body + '\n', { mode: 0o700 })
    try {
      await stub('git', 'printf "%s\\n" "$FIXTURE_ROOT"')
      await stub('uname', 'if [[ "$1" == -s ]]; then echo MINGW64_NT-10.0; else echo x86_64; fi')
      // Any bun call (preflight, install, smoke or seal) is recorded and stops the script.
      await stub('bun', 'printf "%s\\n" "$*" > "$FIXTURE_ROOT/bun-call"; exit 74')
      const run = (args: string[], extra: Record<string, string> = {}) =>
        Bun.spawnSync(['bash', script, ...args], {
          env: {
            PATH: bin + delimiter + process.env.PATH,
            DESKTOP_PLATFORM: 'windows-x64',
            FIXTURE_ROOT: root,
            ...extra,
          },
        })
      const bad = run(['sign'])
      expect(bad.exitCode).toBe(2)
      expect(bad.stderr.toString()).toContain('Expected all, stage or finish')

      for (const name of [
        'WINDOWS_SIGNING_PFX_B64',
        'WINDOWS_SIGNING_PFX_PASSWORD',
        'AZURE_CLIENT_SECRET',
      ]) {
        const refused = run(['stage'], { [name]: 'secret' })
        expect(refused.exitCode).toBe(1)
        expect(refused.stderr.toString()).toContain(
          'Forbidden credential in build environment: ' + name
        )
      }

      const missing = run(['finish'])
      expect(missing.exitCode).toBe(1)
      expect(missing.stderr.toString()).toContain('Staged output is missing')

      await mkdir(output)
      await mkdir(join(root, 'apps/desktop'), { recursive: true })
      expect(run(['finish']).exitCode).toBe(74)
      expect(await Bun.file(join(root, 'bun-call')).text()).toBe(
        'scripts/smoke-github-preview.ts ' + output + '\n'
      )
      await writeFile(join(output, 'desktop-build.json'), '{}')
      const sealed = run(['finish'])
      expect(sealed.exitCode).toBe(1)
      expect(sealed.stderr.toString()).toContain('Output is already sealed')

      // stage starts with the preflight and never reaches the smoke.
      expect(run(['stage']).exitCode).toBe(74)
      expect(await Bun.file(join(root, 'bun-call')).text()).toBe(
        'scripts/release/hosted-desktop-evidence.ts preflight\n'
      )
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  }
)
