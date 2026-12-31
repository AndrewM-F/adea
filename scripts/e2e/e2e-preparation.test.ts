import { expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  e2ePreparationCommands,
  runE2ePreparation,
  runInheritedCommand,
  type PreparationCommand,
} from './e2e-preparation.ts'

test('starts database, browser dependencies, and web build before waiting', async () => {
  const started: PreparationCommand[] = []
  const finish: (() => void)[] = []
  const preparation = runE2ePreparation((command, args) => {
    started.push({ command, args })
    return new Promise<void>((resolve) => finish.push(resolve))
  })

  expect(started).toEqual([...e2ePreparationCommands])
  expect(started.map(({ command, args }) => [command, ...args])).toEqual([
    ['bun', 'scripts/e2e/e2e-setup.ts'],
    ['bunx', 'playwright', 'install', '--with-deps', 'chromium'],
    ['bun', 'run', 'build:web-deps'],
  ])

  finish.forEach((resolve) => resolve())
  await preparation
})

test('waits for sibling preparation processes before surfacing a failure', async () => {
  const finish: { resolve: () => void; reject: (error: Error) => void }[] = []
  const preparation = runE2ePreparation(
    () =>
      new Promise<void>((resolve, reject) => {
        finish.push({ resolve, reject })
      })
  )

  finish[0]!.reject(new Error('database setup failed'))
  let settled = false
  const outcome = preparation.catch((error: unknown) => {
    settled = true
    return error
  })
  await Promise.resolve()
  expect(settled).toBe(false)

  finish[1]!.resolve()
  finish[2]!.resolve()
  const error = (await outcome) as AggregateError
  expect(error).toBeInstanceOf(AggregateError)
  expect(error.message).toBe('E2E preparation failed')
  expect(error.errors[0].message).toContain('database setup failed')
})

/**
 * The environment these cases run with: exactly `variables`, and nothing inherited.
 *
 * The environment is built rather than written as a literal because the generated
 * `apps/web/cloudflare-env.d.ts` makes six Cloudflare bindings `NodeJS.ProcessEnv`
 * members, and a clean environment legitimately has none of them.
 */
function replacedEnvironment(variables: Record<string, string>): NodeJS.ProcessEnv {
  const environment: NodeJS.ProcessEnv = { ...process.env }
  for (const name of Object.keys(environment)) delete environment[name]
  return Object.assign(environment, variables)
}

async function withPreparationCommands(mode: string, run: (log: string) => Promise<void>) {
  const directory = mkdtempSync(join(tmpdir(), 'adea-prep-command-'))
  const previous = process.env
  const log = join(directory, 'calls')
  try {
    writeFileSync(log, '')
    for (const name of ['bun', 'bunx']) {
      const executable = join(directory, name)
      writeFileSync(
        executable,
        `#!/bin/sh\nprintf '%s\\n' '${name} '"$*" >> "$PREP_LOG"\nif [ '${name}' = bunx ]; then\n  case "$PREP_MODE" in exit) exit 7 ;; signal) kill -TERM $$ ;; esac\nfi\nexit 0\n`
      )
      chmodSync(executable, 0o755)
    }
    process.env = replacedEnvironment({ PATH: directory, PREP_LOG: log, PREP_MODE: mode })
    await run(log)
  } finally {
    process.env = previous
    rmSync(directory, { recursive: true, force: true })
  }
}

test('default preparation runs only the three fixture executables and awaits their completion', async () => {
  await withPreparationCommands('ok', async (log) => {
    await runE2ePreparation()
    expect(readFileSync(log, 'utf8').trim().split('\n').toSorted()).toEqual(
      e2ePreparationCommands.map(({ command, args }) => `${command} ${args.join(' ')}`).toSorted()
    )
  })
})

test.each([
  ['exit', 'exit code 7'],
  ['signal', 'signal SIGTERM'],
])('reports %s while still settling sibling commands', async (mode, message) => {
  await withPreparationCommands(mode, async (log) => {
    const error = (await runE2ePreparation().catch((caught: unknown) => caught)) as AggregateError
    expect(error).toBeInstanceOf(AggregateError)
    expect(error.errors).toHaveLength(1)
    expect(error.errors[0].message).toContain(message)
    expect(readFileSync(log, 'utf8').trim().split('\n')).toHaveLength(3)
  })
})

test('aggregates missing executables and preserves non-Error failure causes', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'adea-prep-missing-'))
  const previous = process.env
  try {
    process.env = replacedEnvironment({ PATH: directory })
    const error = (await runE2ePreparation().catch((caught: unknown) => caught)) as AggregateError
    expect(error.errors).toHaveLength(3)
    for (const failure of error.errors)
      expect(failure.message).toMatch(/ENOENT|Executable not found/)
  } finally {
    process.env = previous
    rmSync(directory, { recursive: true, force: true })
  }
  const nonErrorFailure = (await runE2ePreparation(async () => {
    throw 'fixture refusal'
  }).catch((caught: unknown) => caught)) as AggregateError
  expect(nonErrorFailure.errors).toHaveLength(3)
  for (const failure of nonErrorFailure.errors) expect(failure.cause).toBe('fixture refusal')
})

test('aborting preparation terminates and settles owned commands', async () => {
  const controller = new AbortController()
  const preparation = runE2ePreparation(
    undefined,
    [{ command: process.execPath, args: ['-e', 'setInterval(() => {}, 1000)'] }],
    controller.signal
  )
  const outcome = preparation.catch((error: unknown) => error)
  controller.abort()
  const error = (await outcome) as AggregateError
  expect(error).toBeInstanceOf(AggregateError)
  expect(error.errors).toHaveLength(1)
})

test('one inherited command gets only the given environment, and an interrupted run never starts it', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'adea-inherited-command-'))
  const out = join(directory, 'seen')
  const script = `require('node:fs').writeFileSync(${JSON.stringify(out)}, String(process.env.GIVEN) + String(process.env.AMBIENT_FIXTURE))`
  process.env['AMBIENT_FIXTURE'] = 'leaked'
  try {
    await expect(
      runInheritedCommand(process.execPath, ['-e', script], AbortSignal.abort())
    ).rejects.toThrow('Preparation aborted')
    expect(existsSync(out)).toBe(false)
    await runInheritedCommand(
      process.execPath,
      ['-e', script],
      null,
      replacedEnvironment({ GIVEN: 'yes' })
    )
    expect(readFileSync(out, 'utf8')).toBe('yesundefined')
    await expect(runInheritedCommand(process.execPath, ['-e', 'process.exit(4)'])).rejects.toThrow(
      'exit code 4'
    )
  } finally {
    delete process.env['AMBIENT_FIXTURE']
    rmSync(directory, { recursive: true, force: true })
  }
})

/** How many live fixture descendants carry `marker` in their command line. */
function descendantsNaming(marker: string): number {
  const listing = spawnSync('ps', ['-eo', 'args'], { encoding: 'utf8' }).stdout
  return listing
    .split('\n')
    .filter((line) => line.includes(' descendant ') && line.includes(marker)).length
}

test('interruption terminates descendants before they can write', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'adea-prep-tree-'))
  const started = join(directory, 'started')
  const late = join(directory, 'late')
  const controller = new AbortController()
  try {
    const outcome = runE2ePreparation(
      undefined,
      [
        {
          command: process.execPath,
          args: [join(import.meta.dir, 'fixtures/process-tree.ts'), 'parent', started, late],
        },
      ],
      controller.signal
    ).catch((error: unknown) => error)
    const deadline = Date.now() + 5000
    while (!existsSync(started) && Date.now() < deadline) await Bun.sleep(10)
    expect(existsSync(started)).toBe(true)
    const seenBy = Date.now() + 5000
    while (descendantsNaming(late) === 0) {
      if (Date.now() > seenBy) throw new Error('the fixture never started its descendant')
      await Bun.sleep(10)
    }
    controller.abort()
    expect(await outcome).toBeInstanceOf(AggregateError)
    const goneBy = Date.now() + 5000
    while (descendantsNaming(late) > 0) {
      if (Date.now() > goneBy) throw new Error('the descendant outlived the interruption')
      await Bun.sleep(20)
    }
    // It was killed before its one-second timer could write.
    expect(existsSync(late)).toBe(false)
  } finally {
    controller.abort()
    rmSync(directory, { recursive: true, force: true })
  }
})
