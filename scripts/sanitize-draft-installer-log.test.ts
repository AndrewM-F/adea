import { expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import {
  sanitizeDraftInstallerLog,
  writeDraftInstallerLog,
} from './sanitize-draft-installer-log.mjs'

test('draft diagnostic output contains only bounded fixed categories', () => {
  const input =
    'private-path TOKEN-SENTINEL\nprobe-origin-absent\nprobe-fetch-site-same-origin\n' +
    'installer output: shortcutCount=1, limitReached=true\ninstaller child PowerShell: present\n' +
    'smoke state: installed=false, installerExit=null, guardAck=false, permit=false, rendererProof=false, lastProbe=not attempted\n'
  const output = sanitizeDraftInstallerLog(input)
  expect(output).toContain('shortcutCount=1')
  expect(output).toContain('probe-origin-absent')
  expect(output).toContain('installer child PowerShell: present')
  expect(output).not.toContain('TOKEN-SENTINEL')
  expect(output).not.toContain('private-path')
  expect(
    sanitizeDraftInstallerLog('shortcutCount=900\ninstaller child PowerShell: secret')
  ).not.toContain('shortcutCount=')
})

test('diagnostics refuse oversized input, symlinks and preexisting output', () => {
  const dir = mkdtempSync(join(tmpdir(), 'adea-draft-safe-'))
  try {
    const input = join(dir, 'input')
    writeFileSync(input, 'x'.repeat(128 * 1024 + 1))
    expect(() => writeDraftInstallerLog(input, join(dir, 'a', 'out'))).toThrow()
    writeFileSync(input, 'probe-origin-absent\n')
    symlinkSync(input, join(dir, 'link'))
    expect(() => writeDraftInstallerLog(join(dir, 'link'), join(dir, 'b', 'out'))).toThrow()
    writeDraftInstallerLog(input, join(dir, 'c', 'out'))
    expect(readFileSync(join(dir, 'c', 'out'), 'utf8')).toContain('probe-origin-absent')
    expect(() => writeDraftInstallerLog(input, join(dir, 'c', 'out'))).toThrow()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
