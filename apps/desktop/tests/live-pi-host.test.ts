import { afterEach, describe, expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  createPiHostRestart,
  isPinnedPiHostOverride,
  withoutPiHostOverride,
} from '../../../scripts/desktop/live-pi-host.ts'
import { prefetchPiHostBundle, stagePiHostBundle } from '../scripts/stage-shell.ts'
import { developerPiHostBundlePath } from '../shell/src/pi-device/index'

const directories: string[] = []
afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true })
})

const sha = (text: string) => createHash('sha256').update(text).digest('hex')

/** The host the running app was built from is staged; `next` is what the new pin names. */
function pair() {
  const root = mkdtempSync(join(tmpdir(), 'live-pi-host-'))
  directories.push(root)
  const directory = join(root, 'pi-host')
  const prefetched = join(root, 'pi-host-next')
  mkdirSync(directory)
  writeFileSync(join(directory, 'pi-host.js'), 'old host')
  return {
    directory,
    prefetched,
    staged: join(directory, 'pi-host.js'),
    waiting: join(prefetched, 'pi-host.js'),
    pin: { release: 'workspace-v10.19.0', sha256: sha('new host') },
  }
}

describe('a newly pinned Pi host', () => {
  test('is fetched beside the staged one, and the next stage takes it without a download', async () => {
    const { directory, prefetched, staged, waiting, pin } = pair()
    let downloads = 0
    const fetchImpl = async () => {
      downloads += 1
      return new Response('new host')
    }
    const options = { pin, directory, prefetched, fetchImpl }
    expect(await prefetchPiHostBundle(options)).toEqual({ release: pin.release, state: 'fetched' })
    expect(readFileSync(staged, 'utf8')).toBe('old host')
    expect((await prefetchPiHostBundle(options))?.state).toBe('ready')

    expect(await stagePiHostBundle(options)).toBe(staged)
    expect(readFileSync(staged, 'utf8')).toBe('new host')
    expect(existsSync(waiting)).toBe(false)
    expect((await prefetchPiHostBundle(options))?.state).toBe('staged')
    expect(downloads).toBe(1)
  })

  test('that fails to download, verify or answer in time leaves the staged one alone', async () => {
    const { directory, prefetched, staged, waiting, pin } = pair()
    const attempts: [() => Promise<Response>, string][] = [
      [async () => new Response('', { status: 503 }), 'download failed: 503'],
      [async () => new Response('other'), 'does not match its pinned sha256'],
      [() => Bun.sleep(300).then(() => new Response('new host')), 'took longer than'],
    ]
    for (const [fetchImpl, message] of attempts)
      await expect(
        prefetchPiHostBundle({ pin, directory, prefetched, fetchImpl, timeoutMs: 100 })
      ).rejects.toThrow(message)
    expect(readFileSync(staged, 'utf8')).toBe('old host')
    expect(existsSync(waiting)).toBe(false)
  })

  test('a waiting file that is not the pinned bundle is never staged', async () => {
    const { directory, prefetched, staged, waiting, pin } = pair()
    mkdirSync(prefetched)
    writeFileSync(waiting, 'tampered')
    const fetchImpl = async () => new Response('new host')
    await stagePiHostBundle({ pin, directory, prefetched, fetchImpl })
    expect(readFileSync(staged, 'utf8')).toBe('new host')
  })
})

describe('the live runner restarts the shell onto the pinned host', () => {
  function harness(input: { prefetch?: () => Promise<unknown>; stage?: () => Promise<unknown> }) {
    const steps: string[] = []
    const restart = createPiHostRestart<{ exitCode: number | null; signalCode: null }>({
      prefetch: async () => {
        steps.push('prefetch')
        await input.prefetch?.()
      },
      stage: async () => {
        steps.push('stage')
        await input.stage?.()
      },
      restart: async (_shell, afterDrain) => {
        steps.push('drain')
        await afterDrain()
        steps.push('start')
      },
      log: (line) => steps.push(line),
    })
    return { steps, restart }
  }
  const running = { exitCode: null, signalCode: null }
  const exited = { exitCode: 76, signalCode: null }
  const offline = async () => {
    throw new Error('offline')
  }

  test('fetches while the old shell runs, then drains, stages and starts', async () => {
    const { steps, restart } = harness({})
    await restart(running)
    expect(steps).toEqual(['prefetch', 'drain', 'stage', 'start'])
  })

  test('an unreachable host leaves a running shell running and says so', async () => {
    const { steps, restart } = harness({ prefetch: offline })
    await restart(running)
    expect(steps).toHaveLength(2)
    expect(steps[1]).toContain('(offline); the running app keeps the host it has')
  })

  test('a shell that already exited starts again even when the host cannot be staged', async () => {
    const { steps, restart } = harness({ stage: offline })
    await restart(exited)
    expect(steps[0]).toBe('drain')
    expect(steps[2]).toContain('starting without Octy')
    expect(steps.at(-1)).toBe('start')
  })

  test('two requests at once are one restart', async () => {
    const { steps, restart } = harness({})
    await Promise.all([restart(running), restart(running)])
    expect(steps.filter((step) => step === 'start')).toHaveLength(1)
    await restart(running)
    expect(steps.filter((step) => step === 'start')).toHaveLength(2)
  })
})

describe('a Pi host override handed to the live runner', () => {
  const git = (cwd: string, ...args: string[]) => {
    const done = Bun.spawnSync(['git', '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], {
      cwd,
      env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' },
    })
    return { status: done.exitCode, output: done.stdout.toString() }
  }

  test('is a pinned release when its digest is, or was, in the pin; anything else is kept', () => {
    const checkout = mkdtempSync(join(tmpdir(), 'live-pi-host-git-'))
    directories.push(checkout)
    const file = join(checkout, 'apps/desktop/shell/src/pi-device/pi-host-pin.json')
    mkdirSync(join(file, '..'), { recursive: true })
    expect(git(checkout, 'init', '-q').status).toBe(0)
    for (const name of ['old', 'new']) {
      writeFileSync(file, JSON.stringify({ sha256: sha(name) }))
      git(checkout, 'add', '-A')
      expect(git(checkout, 'commit', '-qm', name).status).toBe(0)
    }
    const pinned = (sha256: string | undefined) =>
      isPinnedPiHostOverride({
        environment: { ADEA_PI_HOST_BUNDLE: '/b.js', ADEA_PI_HOST_BUNDLE_SHA256: sha256 },
        run: (command, args, cwd) => {
          expect(command).toBe('git')
          return git(cwd, ...args)
        },
        checkout,
      })
    expect(pinned(sha('old'))).toBe(true)
    expect(pinned(sha('new'))).toBe(true)
    expect(pinned(sha('mine'))).toBe(false)
    expect(pinned('--all')).toBe(false)
    expect(pinned(undefined)).toBe(false)
  })

  test('is dropped whole, and the shell takes the staged bundle in a developer app only', () => {
    expect(
      withoutPiHostOverride({
        PATH: '/bin',
        ADEA_PI_HOST_BUNDLE: '/b.js',
        ADEA_PI_HOST_BUNDLE_SHA256: 'x',
        ADEA_PI_HOST_BUNDLE_OCTY_MACHINES: '1',
      })
    ).toEqual({ PATH: '/bin' })
    const environment = { ADEA_LIVE_PI_HOST_BUNDLE: '/staged/pi-host.js' }
    expect(developerPiHostBundlePath(environment, true, () => true)).toBe('/staged/pi-host.js')
    expect(developerPiHostBundlePath(environment, true, () => false)).toBeUndefined()
    expect(developerPiHostBundlePath(environment, false, () => true)).toBeUndefined()
  })
})
