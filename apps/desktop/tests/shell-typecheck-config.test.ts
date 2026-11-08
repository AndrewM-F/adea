import { afterEach, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const temporary: string[] = []
afterEach(() => {
  for (const directory of temporary.splice(0)) rmSync(directory, { recursive: true, force: true })
})

function checkSource(source: string) {
  const directory = mkdtempSync(join(tmpdir(), 'adea-shell-types-'))
  temporary.push(directory)
  const config = JSON.parse(
    readFileSync(new URL('../shell/tsconfig.json', import.meta.url), 'utf8')
  )
  // Exercise the shell's real resolution/strictness settings without requiring emitted workspace
  // declarations. The fixture does not use Bun globals, so it needs no installed ambient types.
  config.compilerOptions.types = []
  config.include = ['src/**/*.ts']
  writeFileSync(join(directory, 'tsconfig.json'), JSON.stringify(config))
  mkdirSync(join(directory, 'src'))
  const dependency = join(directory, 'node_modules', '@adea-ai', 'fixture')
  mkdirSync(join(dependency, 'src'), { recursive: true })
  writeFileSync(
    join(dependency, 'package.json'),
    JSON.stringify({
      name: '@adea-ai/fixture',
      type: 'module',
      exports: {
        '.': {
          types: './dist/index.d.ts',
          development: './src/index.ts',
          import: './dist/index.js',
        },
      },
    })
  )
  writeFileSync(join(dependency, 'src/index.ts'), 'export const value: number = 42\n')
  writeFileSync(join(directory, 'src/index.ts'), source)
  return Bun.spawnSync([process.execPath, 'check', '-p', 'tsconfig.json'], { cwd: directory })
}

test('shell typecheck resolves workspace source before dist has been built', () => {
  const result = checkSource(
    'import { value } from "@adea-ai/fixture"; const count: number = value\n'
  )
  expect(result.exitCode, result.stdout.toString() + result.stderr.toString()).toBe(0)
})

test('source resolution still reports incompatible workspace types', () => {
  const result = checkSource(
    'import { value } from "@adea-ai/fixture"; const count: string = value\n'
  )
  expect(result.exitCode).not.toBe(0)
  expect(result.stdout.toString() + result.stderr.toString()).toContain('TS2322')
})
