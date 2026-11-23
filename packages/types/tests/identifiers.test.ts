import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import {
  parseAgentId,
  parseDeviceId,
  parseProjectId,
  parseUserId,
  parseWorkspaceId,
} from '../src/identifiers'

const source = new URL('../src/identifiers.ts', import.meta.url)
const packageRoot = join(import.meta.dir, '..')
const compiler = join(packageRoot, '../../node_modules/typescript/bin/tsc')

describe('typed identifiers', () => {
  test('parsers keep the value unchanged, so the wire is the same string', () => {
    const value = '0195f0a2-7c1e-7b7a-9e3d-2f1a0b9c8d7e'
    expect(parseWorkspaceId(value)).toBe(value)
    expect(parseProjectId(value)).toBe(value)
    expect(parseAgentId(value)).toBe(value)
    expect(parseDeviceId(value)).toBe(value)
    expect(parseUserId(value)).toBe(value)
  })

  test('parsers refuse an empty string for every kind', () => {
    expect(() => parseWorkspaceId('')).toThrow(TypeError)
    expect(() => parseProjectId('')).toThrow(TypeError)
    expect(() => parseAgentId('')).toThrow(TypeError)
    expect(() => parseDeviceId('')).toThrow(TypeError)
    expect(() => parseUserId('')).toThrow(TypeError)
  })

  test('the declaration imports nothing, so it stays Effect-free', () => {
    const text = readFileSync(source, 'utf8')
    expect(text).not.toMatch(/from\s+['"]effect/u)
    expect(text).not.toMatch(/import\(\s*['"]effect/u)
    expect(text).not.toMatch(/^import\s/mu)
  })

  test('the compile fixture passes: every expect-error line is an error', () => {
    const run = Bun.spawnSync(
      [
        compiler,
        '-p',
        join(packageRoot, 'tests/types/tsconfig.json'),
        '--noEmit',
        '--pretty',
        'false',
      ],
      { cwd: packageRoot }
    )
    const output = `${run.stdout.toString()}${run.stderr.toString()}`
    expect(output).toBe('')
    expect(run.exitCode).toBe(0)
  })
})
