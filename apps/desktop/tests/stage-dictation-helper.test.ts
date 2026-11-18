import { describe, expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { stageVoicePackageHelper } from '../scripts/stage-shell.mjs'

/** A fake voice checkout with a packaging script that drops a helper binary. */
function withVoicePackage(run: (packageRoot: string, directory: string) => void) {
  const root = mkdtempSync(join(tmpdir(), 'adea-voice-'))
  const packageRoot = join(root, 'voice')
  const directory = join(root, 'stage')
  mkdirSync(join(packageRoot, 'scripts'), { recursive: true })
  mkdirSync(directory, { recursive: true })
  writeFileSync(join(packageRoot, 'scripts', 'package-helper.sh'), '#!/bin/sh\n', 'utf8')
  return Promise.resolve()
    .then(() => run(packageRoot, directory))
    .finally(() => rmSync(root, { recursive: true, force: true }))
}

describe('desktop dictation helper staging', () => {
  test('without a voice checkout the built-in helper is used', () => {
    expect(stageVoicePackageHelper({}, () => ({ status: 0 }), '/tmp/x', 'darwin')).toBe(false)
  })

  test('off macOS nothing is staged', () =>
    withVoicePackage(async (packageRoot, directory) => {
      expect(
        stageVoicePackageHelper(
          { ADEA_VOICE_PACKAGE: packageRoot },
          () => ({ status: 0 }),
          directory,
          'linux'
        )
      ).toBe(false)
    }))

  test('a voice checkout is packaged and renamed to the helper filename the shell expects', () =>
    withVoicePackage(async (packageRoot, directory) => {
      const run = (_command: string, args: readonly string[]) => {
        // The packaging script's contract: it writes adea-voice-helper into its directory.
        writeFileSync(join(args[1], 'adea-voice-helper'), 'binary', 'utf8')
        return { status: 0 }
      }
      expect(
        stageVoicePackageHelper({ ADEA_VOICE_PACKAGE: packageRoot }, run, directory, 'darwin')
      ).toBe(true)
      expect(existsSync(join(directory, 'adea-dictate'))).toBe(true)
      expect(existsSync(join(directory, 'adea-voice-helper'))).toBe(false)
    }))

  test('a failing package build falls back instead of shipping no dictation', () =>
    withVoicePackage(async (packageRoot, directory) => {
      const run = () => ({ status: 1, stderr: 'swift: no such module' })
      expect(
        stageVoicePackageHelper({ ADEA_VOICE_PACKAGE: packageRoot }, run, directory, 'darwin')
      ).toBe(false)
    }))

  test('a checkout without the packaging script falls back', () =>
    withVoicePackage(async (packageRoot, directory) => {
      rmSync(join(packageRoot, 'scripts', 'package-helper.sh'))
      expect(
        stageVoicePackageHelper(
          { ADEA_VOICE_PACKAGE: packageRoot },
          () => ({ status: 0 }),
          directory,
          'darwin'
        )
      ).toBe(false)
    }))
})
