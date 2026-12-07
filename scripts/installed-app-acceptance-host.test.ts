// The host-side decisions of the installed-application acceptance lane.
//
// Nothing here installs, launches, registers or opens an application. Every
// case reads or writes a temporary directory the case itself created, and the
// entry point is exercised only on the path that stops at the preflight: the
// isolation registry is empty, so the lane never reaches the install step.
//
// What these cases pin:
//   - the teardown removes a directory only while the ownership marker, the
//     parent and the location all still agree;
//   - the application-support path and the isolation evidence are read from
//     the bundle's own identity, and an unreadable identity falls back to the
//     documented defaults rather than to a guess;
//   - a write that arrives after the log closed is counted, and closing twice
//     is safe;
//   - the entry point refuses to run without a bundle, and without a proved
//     isolation route it writes the preflight artifact, installs nothing and
//     exits non-zero.
import { afterEach, describe, expect, spyOn, test } from 'bun:test'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  ACCEPTANCE_OWNER_MARKER,
  createDisposableRoot,
  createLogFailureLedger,
  INSTALLED_APP_IDENTIFIER,
  isolationEvidenceForBundle,
  main,
  openAcceptanceLog,
  removeOwnedRoot,
  resolveOwnedApplicationSupportPath,
} from './installed-app/installed-app-acceptance'

const scratch: string[] = []
function scratchDirectory(prefix = 'adea-acceptance-host-'): string {
  const directory = mkdtempSync(join(tmpdir(), prefix))
  scratch.push(directory)
  return directory
}
afterEach(() => {
  for (const directory of scratch.splice(0)) rmSync(directory, { force: true, recursive: true })
})

describe('the teardown removes only a directory this run still owns', () => {
  test('removes the directory it created', () => {
    const root = createDisposableRoot({ parent: scratchDirectory() })
    const removal = removeOwnedRoot(root)
    expect(removal.removed).toBe(true)
    expect(existsSync(root.path)).toBe(false)
  })

  test('refuses a directory whose marker is gone', () => {
    const root = createDisposableRoot({ parent: scratchDirectory() })
    rmSync(root.markerPath)
    const removal = removeOwnedRoot(root)
    expect(removal.removed).toBe(false)
    expect(removal.reason).toBe('the directory carries no ownership marker')
    expect(existsSync(root.path)).toBe(true)
  })

  test("refuses a directory that carries another run's marker", () => {
    const root = createDisposableRoot({ parent: scratchDirectory() })
    writeFileSync(root.markerPath, 'another-run-token\n')
    const removal = removeOwnedRoot(root)
    expect(removal.removed).toBe(false)
    expect(removal.reason).toContain('another run')
    expect(existsSync(root.path)).toBe(true)
  })

  test('refuses to remove the parent itself', () => {
    const parent = scratchDirectory()
    writeFileSync(join(parent, ACCEPTANCE_OWNER_MARKER), 'token\n')
    const removal = removeOwnedRoot({
      path: parent,
      parent,
      token: 'token',
      markerPath: join(parent, ACCEPTANCE_OWNER_MARKER),
    })
    expect(removal).toEqual({ removed: false, reason: 'the directory is the parent itself' })
    expect(existsSync(parent)).toBe(true)
  })

  test('refuses a directory outside the parent it was created in', () => {
    const parent = scratchDirectory()
    const elsewhere = scratchDirectory()
    writeFileSync(join(elsewhere, ACCEPTANCE_OWNER_MARKER), 'token\n')
    const removal = removeOwnedRoot({
      path: elsewhere,
      parent,
      token: 'token',
      markerPath: join(elsewhere, ACCEPTANCE_OWNER_MARKER),
    })
    expect(removal.removed).toBe(false)
    expect(removal.reason).toBe('the directory is outside the parent it was created in')
    expect(existsSync(elsewhere)).toBe(true)
  })
})

/** A bundle whose version record holds the given text (none when null). */
function bundleWithVersion(version: string | null): string {
  const bundle = join(scratchDirectory(), 'Adea-dev.app')
  mkdirSync(join(bundle, 'Contents', 'Resources'), { recursive: true })
  if (version !== null)
    writeFileSync(join(bundle, 'Contents', 'Resources', 'version.json'), version)
  return bundle
}

describe('the application-support path comes from the bundle identity', () => {
  test('defaults to the product identifier on the dev channel', () => {
    expect(resolveOwnedApplicationSupportPath({ home: '/home/operator' })).toBe(
      `/home/operator/Library/Application Support/${INSTALLED_APP_IDENTIFIER}/dev`
    )
  })

  test('names an explicit identifier and channel', () => {
    expect(
      resolveOwnedApplicationSupportPath({
        home: '/home/operator',
        identifier: 'dev.example.app',
        channel: 'stable',
      })
    ).toBe('/home/operator/Library/Application Support/dev.example.app/stable')
  })

  test('reads the identifier and the channel the bundle declares', () => {
    const bundle = bundleWithVersion(
      JSON.stringify({ identifier: 'dev.example.app', channel: 'beta' })
    )
    const evidence = isolationEvidenceForBundle(bundle, '/home/operator')
    expect(evidence.realRoot).toBe('/home/operator/Library/Application Support/dev.example.app')
    expect(evidence.profilePath).toBe(
      '/home/operator/Library/Application Support/dev.example.app/beta'
    )
    expect(evidence.claimed).toBeUndefined()
  })

  test('falls back to the defaults for a missing version record', () => {
    const evidence = isolationEvidenceForBundle(bundleWithVersion(null), '/home/operator')
    expect(evidence.realRoot).toBe(
      `/home/operator/Library/Application Support/${INSTALLED_APP_IDENTIFIER}`
    )
    expect(evidence.profilePath.endsWith('/dev')).toBe(true)
  })

  test('falls back to the defaults for a record that is not JSON', () => {
    const evidence = isolationEvidenceForBundle(bundleWithVersion('not json'), '/home/operator')
    expect(evidence.realRoot.endsWith(INSTALLED_APP_IDENTIFIER)).toBe(true)
    expect(evidence.profilePath.endsWith('/dev')).toBe(true)
  })

  test('ignores an identifier or channel that is not text', () => {
    const evidence = isolationEvidenceForBundle(
      bundleWithVersion(JSON.stringify({ identifier: 7, channel: ['stable'] })),
      '/home/operator'
    )
    expect(evidence.realRoot.endsWith(INSTALLED_APP_IDENTIFIER)).toBe(true)
    expect(evidence.profilePath.endsWith('/dev')).toBe(true)
  })
})

describe('a log write after the log closed is counted', () => {
  test('counts the write and the ledger sees it', () => {
    const ledger = createLogFailureLedger()
    const log = openAcceptanceLog(join(scratchDirectory(), 'app.log'), ledger)
    expect(log.write(Buffer.from('before'))).toBe(true)
    log.close()
    expect(log.write(Buffer.from('after'))).toBe(false)
    expect(log.failures()).toBe(1)
    expect(ledger.count()).toBe(1)
  })

  test('closing twice is safe and adds no failure', () => {
    const log = openAcceptanceLog(join(scratchDirectory(), 'app.log'))
    log.close()
    log.close()
    expect(log.failures()).toBe(0)
  })

  test('the bytes written before the close are on disk', () => {
    const path = join(scratchDirectory(), 'app.log')
    const log = openAcceptanceLog(path)
    log.write(Buffer.from('kept'))
    log.close()
    expect(readFileSync(path, 'utf8')).toBe('kept')
  })
})

describe('the entry point stops at the preflight', () => {
  class Exit extends Error {
    constructor(readonly code: number | undefined) {
      super(`exit ${code}`)
    }
  }

  async function runMain(args: string[]): Promise<{ code: number | undefined; output: string }> {
    const argv = process.argv
    const lines: string[] = []
    const exit = spyOn(process, 'exit').mockImplementation(((code?: number) => {
      throw new Exit(code)
    }) as never)
    const log = spyOn(console, 'log').mockImplementation((line: unknown) => {
      lines.push(String(line))
    })
    const error = spyOn(console, 'error').mockImplementation((line: unknown) => {
      lines.push(String(line))
    })
    process.argv = ['bun', 'installed-app-acceptance.ts', ...args]
    try {
      await main()
      return { code: undefined, output: lines.join('\n') }
    } catch (thrown) {
      if (thrown instanceof Exit) return { code: thrown.code, output: lines.join('\n') }
      throw thrown
    } finally {
      process.argv = argv
      exit.mockRestore()
      log.mockRestore()
      error.mockRestore()
    }
  }

  test('refuses to run without a bundle', async () => {
    const { code, output } = await runMain([])
    expect(code).toBe(2)
    expect(output).toContain('usage: installed-app-acceptance.ts --app-bundle')
  })

  test('writes the preflight artifact, installs nothing and exits non-zero', async () => {
    const parent = scratchDirectory()
    const artifact = join(parent, 'nested', 'preflight.json')
    const { code, output } = await runMain([
      '--app-bundle',
      join(parent, 'Adea-dev.app'),
      '--artifact',
      artifact,
      '--profile-parent',
      parent,
    ])
    expect(code).toBe(1)
    expect(output).toContain('NOT installed, NOT registered and NOT launched')
    const recorded = JSON.parse(readFileSync(artifact, 'utf8')) as {
      launched: boolean
      installed: boolean
      registered: boolean
      summary: { ok: boolean }
    }
    expect(recorded.launched).toBe(false)
    expect(recorded.installed).toBe(false)
    expect(recorded.registered).toBe(false)
    expect(recorded.summary.ok).toBe(false)
    // The run created no profile directory and no install root.
    expect(readdirSync(parent).toSorted()).toEqual(['nested'])
  })

  test('names the artifact itself when the caller names none', async () => {
    const parent = scratchDirectory()
    const { code } = await runMain([
      '--app-bundle',
      join(parent, 'Adea-dev.app'),
      '--profile-parent',
      parent,
    ])
    expect(code).toBe(1)
    const written = readdirSync(parent)
    expect(written).toHaveLength(1)
    expect(written[0]).toMatch(/^adea-acceptance-preflight-[0-9a-f]{8}\.json$/)
  })
})
