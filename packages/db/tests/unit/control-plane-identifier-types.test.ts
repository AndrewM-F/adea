import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

// Compile-time negatives for the Control Plane identifier helpers. The fixture lives in
// tests/types and is compiled with the repository's TypeScript binary. It is not part of the
// package typecheck, so this test is the one that reads it: the compiler must report an error on
// exactly the lines tagged `// expect-error <code>`, with that code, and nothing else.
// Typed IDs land later; until then this pins what the current signatures already reject.

const packageRoot = join(import.meta.dir, '../..')
const fixtureConfig = join(packageRoot, 'tests/types/tsconfig.json')
const fixtureFile = join(packageRoot, 'tests/types/control-plane-identifiers.fixture.ts')
const compiler = join(packageRoot, '../../node_modules/typescript/bin/tsc')

describe('Control Plane identifier helpers reject misuse at compile time', () => {
  test('the compiler reports exactly the tagged errors in the fixture', () => {
    const source = readFileSync(fixtureFile, 'utf8').split('\n')
    const expected = source.flatMap((text, index) => {
      const tag = /\/\/ expect-error (TS\d+)$/u.exec(text)
      return tag ? [`${index + 1}:${tag[1]}`] : []
    })
    expect(expected.length).toBeGreaterThan(0)

    const run = Bun.spawnSync([compiler, '-p', fixtureConfig, '--noEmit', '--pretty', 'false'], {
      cwd: packageRoot,
    })
    const output = `${run.stdout.toString()}${run.stderr.toString()}`
    const reported = [...output.matchAll(/^(.+?)\((\d+),\d+\): error (TS\d+):/gmu)]
      .filter((match) => match[1]!.endsWith('control-plane-identifiers.fixture.ts'))
      .map((match) => `${match[2]}:${match[3]}`)

    expect(reported).toEqual(expected)
  })
})
