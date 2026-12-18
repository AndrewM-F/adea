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
