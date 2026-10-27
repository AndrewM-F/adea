import { expect, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  extractInstaller,
  extractPreflightRuntime,
  isolatedInstallerEnv,
  prepareCiPreload,
  preflightWorkerGuard,
} from './test-desktop-release-install.mjs'

test.skipIf(process.platform !== 'win32')(
  'system bsdtar extracts a real ZIP and refuses unsafe members',
  () => {
    const root = mkdtempSync(join(tmpdir(), 'adea zip fixture '))
    try {
      const script = join(root, 'fixture.ps1')
      writeFileSync(
        script,
        `param([string]$Target, [string]$Extra)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.IO.Compression.FileSystem
$zip = [System.IO.Compression.ZipFile]::Open($Target, 'Create')
try {
  foreach ($name in @('Adea-Setup.exe', '.installer/Adea-Setup.metadata.json', '.installer/Adea-Setup.tar.zst', $Extra)) {
    if (!$name) { continue }
    $entry = $zip.CreateEntry($name)
    $writer = New-Object System.IO.StreamWriter($entry.Open())
    try { $writer.Write('inert fixture') } finally { $writer.Dispose() }
  }
} finally { $zip.Dispose() }
`
      )
      for (const [index, extra] of ['', '../escape', '..\\escape'].entries()) {
        const archive = join(root, `fixture ${index}.zip`)
        const incoming = join(root, `incoming ${index}`)
        mkdirSync(incoming)
        execFileSync(
          join(process.env.SystemRoot!, 'System32/WindowsPowerShell/v1.0/powershell.exe'),
          ['-NoProfile', '-NonInteractive', '-File', script, archive, extra],
          { timeout: 30_000 }
        )
        if (extra) {
          expect(() => extractInstaller('windows-x64', archive, incoming, process.env)).toThrow()
          expect(readdirSync(incoming)).toEqual([])
        } else {
          extractInstaller('windows-x64', archive, incoming, process.env)
          expect(readFileSync(join(incoming, 'Adea-Setup.exe'), 'utf8')).toBe('inert fixture')
          expect(readFileSync(join(incoming, '.installer/Adea-Setup.tar.zst'), 'utf8')).toBe(
            'inert fixture'
          )
        }
      }
      const invalid = join(root, 'invalid.zip')
      const incoming = join(root, 'invalid-incoming')
      mkdirSync(incoming)
      writeFileSync(invalid, 'not a ZIP')
      expect(() => extractInstaller('windows-x64', invalid, incoming, process.env)).toThrow()
      expect(readdirSync(incoming)).toEqual([])
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  },
  30_000
)

test.skipIf(process.platform !== 'win32')(
  'real Windows Bun loads the absolute CI preload and guards its worker from a different cwd',
  () => {
    const root = mkdtempSync(join(tmpdir(), 'adea-preload-fixture-'))
    try {
      const incoming = join(root, 'incoming')
      const profile = join(root, 'preflight')
      const cwd = join(root, 'cwd with spaces')
      const unsafe = join(root, 'unsafe path')
      mkdirSync(incoming)
      mkdirSync(profile)
      mkdirSync(cwd)
      mkdirSync(unsafe)
      expect(() => prepareCiPreload(unsafe)).toThrow('Cannot represent preload path')
      const env = {
        ...isolatedInstallerEnv(process.env, root, 'win32'),
        ADEA_SHELL_PORT: '33333',
        BUN_OPTIONS: prepareCiPreload(incoming),
      }
      expect(env.ELECTROBUN_INSTALLER_UI_AUTOCLOSE).toBe('1')
      expect(env.BUN_OPTIONS).toMatch(/^--preload=[A-Za-z]:\\\S+$/)
      for (const name of [
        'desktop-renderer-preload.mjs',
        'desktop-renderer-worker.mjs',
        'desktop-worker-guard.mjs',
        'desktop-renderer-probe.mjs',
      ])
        expect(readFileSync(join(incoming, '.adea-ci', name))).toEqual(
          readFileSync(new URL(`./${name}`, import.meta.url))
        )
      preflightWorkerGuard(process.execPath, profile, env, cwd)
      expect(readFileSync(join(profile, 'preflight.trace'), 'utf8')).toContain('entry-permitted')
      unlinkSync(join(incoming, '.adea-ci', 'desktop-worker-guard.mjs'))
      const failed = join(root, 'missing module')
      mkdirSync(failed)
      expect(() => preflightWorkerGuard(process.execPath, failed, env, cwd)).toThrow()
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  },
  30_000
)

test.skipIf(process.platform !== 'win32')(
  'GNU tar selectively extracts a zstd runtime into a native Windows path with spaces',
  () => {
    const root = mkdtempSync(join(tmpdir(), 'adea tar fixture '))
    const previous = process.env.TAR_OPTIONS
    try {
      process.env.TAR_OPTIONS = '--force-local'
      expect(execFileSync('tar', ['--version'], { encoding: 'utf8' })).toContain('GNU tar')
      const source = join(root, 'source')
      const destination = join(root, 'runtime preflight')
      mkdirSync(join(source, 'Adea', 'bin'), { recursive: true })
      mkdirSync(destination)
      const bytes = Buffer.from('inert runtime fixture\n')
      writeFileSync(join(source, 'Adea', 'bin', 'bun.exe'), bytes)
      writeFileSync(join(source, 'Adea', 'bin', 'other.exe'), 'not selected')
      const archive = join(root, 'payload fixture.tar.zst')
      execFileSync('tar', ['--zstd', '-cf', archive, 'Adea'], { cwd: source, timeout: 30_000 })
      extractPreflightRuntime(archive, destination, 'Adea/bin/bun.exe')
      expect(readFileSync(join(destination, 'Adea', 'bin', 'bun.exe'))).toEqual(bytes)
      expect(readdirSync(join(destination, 'Adea', 'bin'))).toEqual(['bun.exe'])
      expect(() => extractPreflightRuntime(archive, destination, 'Adea/bin/missing.exe')).toThrow()
    } finally {
      if (previous === undefined) delete process.env.TAR_OPTIONS
      else process.env.TAR_OPTIONS = previous
      rmSync(root, { recursive: true, force: true })
    }
  },
  30_000
)
