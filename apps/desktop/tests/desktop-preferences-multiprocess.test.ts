import { afterEach, describe, expect, test } from 'bun:test'
import { existsSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const children = new Set<Bun.Subprocess>()
const childModule = new URL('../shell/src/desktop-preferences-store.ts', import.meta.url).href

const childProgram = `
import { Database } from 'bun:sqlite'
import { existsSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const mode = process.env.PREFERENCES_CHILD_MODE
const stateDir = process.env.PREFERENCES_CHILD_STATE_DIR
const moduleUrl = process.env.PREFERENCES_CHILD_MODULE
if (!stateDir || !moduleUrl) throw new Error('child_environment_missing')

if (mode === 'hold-lock') {
  const db = new Database(join(stateDir, 'preferences-coordination.sqlite'), { create: true })
  db.exec('PRAGMA busy_timeout=1000; BEGIN IMMEDIATE;')
  globalThis.__preferencesLockDatabase = db
  writeFileSync(process.env.PREFERENCES_CHILD_READY_FILE!, 'ready')
  setInterval(() => {}, 1000)
} else {
  const { createDesktopPreferencesStore } = await import(moduleUrl)
  const blockAfterPersist = () => {
    const path = process.env.PREFERENCES_CHILD_READY_FILE
    if (!path) throw new Error('child_ready_file_missing')
    writeFileSync(path, 'persisted')
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10000)
  }
  const store = createDesktopPreferencesStore(stateDir, {
    ...(mode === 'crash-after-revision' ? { afterRevisionPersisted: blockAfterPersist } : {}),
    ...(mode === 'crash-after-preferences' ? { afterPreferencesPersisted: blockAfterPersist } : {}),
  })
  const readyFile = process.env.PREFERENCES_CHILD_READY_FILE
  const goFile = process.env.PREFERENCES_CHILD_GO_FILE
  if (readyFile && goFile) {
    writeFileSync(readyFile, 'ready')
    const deadline = Date.now() + 5000
    while (!existsSync(goFile)) {
      if (Date.now() >= deadline) throw new Error('preferences_child_gate_timeout')
      await new Promise((resolve) => setTimeout(resolve, 5))
    }
  }
  const input = JSON.parse(process.env.PREFERENCES_CHILD_INPUT ?? '{}')
  let value
  try {
    switch (mode) {
      case 'snapshot': value = store.snapshot(); break
      case 'compare-save': value = store.compareSave(input.revision, input.preferences); break
      case 'crash-after-revision':
      case 'crash-after-preferences':
        value = store.compareSave(input.revision, input.preferences)
        break
      case 'fence': value = store.fence(); break
      case 'legacy-save': store.saveLegacy(input.preferences); value = { saved: true }; break
      case 'load': value = store.load(); break
      default: throw new Error('child_mode_invalid')
    }
  } catch (error) {
    value = { error: error instanceof Error ? error.message : String(error) }
  }
  process.stdout.write(JSON.stringify(value) + '\\n')
}
`

function spawnChild(
  mode: string,
  stateDir: string,
  input?: unknown,
  readyFile?: string,
  goFile?: string
) {
  const child = Bun.spawn([process.execPath, '-e', childProgram], {
    env: {
      ...process.env,
      PREFERENCES_CHILD_MODE: mode,
      PREFERENCES_CHILD_STATE_DIR: stateDir,
      PREFERENCES_CHILD_MODULE: childModule,
      ...(input === undefined ? {} : { PREFERENCES_CHILD_INPUT: JSON.stringify(input) }),
      ...(readyFile === undefined ? {} : { PREFERENCES_CHILD_READY_FILE: readyFile }),
      ...(goFile === undefined ? {} : { PREFERENCES_CHILD_GO_FILE: goFile }),
    },
    stdout: 'pipe',
    stderr: 'pipe',
  })
  children.add(child)
  return child
}

async function finishChild(child: Bun.Subprocess, timeoutMs = 5_000) {
  let timeout: ReturnType<typeof setTimeout> | undefined
  try {
    const finished = Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ])
    const result = await Promise.race([
      finished,
      new Promise<never>((_, reject) => {
        timeout = setTimeout(() => reject(new Error('preferences_child_timeout')), timeoutMs)
      }),
    ])
    const [exitCode, stdout, stderr] = result
    if (exitCode !== 0) throw new Error(`preferences_child_exit_${exitCode}: ${stderr}`)
    return stdout.trim() ? JSON.parse(stdout.trim()) : undefined
  } catch (error) {
    try {
      child.kill('SIGKILL')
    } catch {
      /* The child may already have exited. */
    }
    await child.exited
    throw error
  } finally {
    if (timeout) clearTimeout(timeout)
    children.delete(child)
  }
}

async function runChild(mode: string, stateDir: string, input?: unknown) {
  return finishChild(spawnChild(mode, stateDir, input))
}

async function waitForFile(path: string, timeoutMs = 5_000) {
  const deadline = Date.now() + timeoutMs
  while (!existsSync(path)) {
    if (Date.now() >= deadline) throw new Error('preferences_lock_holder_timeout')
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

async function killAndReap(child: Bun.Subprocess) {
  try {
    child.kill('SIGKILL')
  } catch {
    /* The child may already have exited. */
  }
  await child.exited
  await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()])
  children.delete(child)
}

afterEach(async () => {
  for (const child of children) {
    try {
      child.kill('SIGKILL')
    } catch {
      /* The child may already have exited. */
    }
    await child.exited
    children.delete(child)
  }
})

describe('desktop preference coordination across Bun processes', () => {
  test('shares snapshots, serializes compare-save, fences old tokens, and cuts off legacy saves', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'adea-preferences-processes-'))
    const stateDir = join(dataDir, 'desktop-state')
    mkdirSync(stateDir, { recursive: true })
    try {
      const snapshots = await Promise.all([
        runChild('snapshot', stateDir),
        runChild('snapshot', stateDir),
      ])
      const first = snapshots[0] as { revision: string; preferences: unknown }
      const second = snapshots[1] as { revision: string; preferences: unknown }
      expect(first.revision).toBe(second.revision)

      const goFile = join(dataDir, 'compare-go')
      const firstReadyFile = join(dataDir, 'compare-first-ready')
      const secondReadyFile = join(dataDir, 'compare-second-ready')
      const compareChildren = [
        spawnChild(
          'compare-save',
          stateDir,
          {
            revision: first.revision,
            preferences: { winner: 'first' },
          },
          firstReadyFile,
          goFile
        ),
        spawnChild(
          'compare-save',
          stateDir,
          {
            revision: second.revision,
            preferences: { winner: 'second' },
          },
          secondReadyFile,
          goFile
        ),
      ]
      await Promise.all([waitForFile(firstReadyFile), waitForFile(secondReadyFile)])
      writeFileSync(goFile, 'go')
      const writes = (await Promise.all(
        compareChildren.map((child) => finishChild(child))
      )) as Array<{
        updated: boolean
        revision: string
      }>
      expect(writes.filter((write) => write.updated)).toHaveLength(1)
      expect(writes.filter((write) => !write.updated)).toHaveLength(1)
      const winner = writes.find((write) => write.updated)!
      const saved = await runChild('load', stateDir)
      expect(['first', 'second']).toContain((saved as { winner: string }).winner)

      const fenced = (await runChild('fence', stateDir)) as { revision: string }
      expect(fenced.revision).not.toBe(winner.revision)
      expect(
        await runChild('compare-save', stateDir, {
          revision: winner.revision,
          preferences: { stale: true },
        })
      ).toEqual({ updated: false, revision: fenced.revision })
      expect(await runChild('legacy-save', stateDir, { preferences: { stale: 'legacy' } })).toEqual(
        { error: 'desktop_preferences_versioned_required' }
      )
      expect(await runChild('load', stateDir)).toEqual(saved)
    } finally {
      rmSync(dataDir, { recursive: true, force: true })
    }
  })

  test('releases the SQLite mutex when its holder process is killed', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'adea-preferences-lock-release-'))
    const stateDir = join(dataDir, 'desktop-state')
    mkdirSync(stateDir, { recursive: true })
    const readyFile = join(dataDir, 'lock-ready')
    const waiterReadyFile = join(dataDir, 'waiter-ready')
    const waiterGoFile = join(dataDir, 'waiter-go')
    try {
      await runChild('snapshot', stateDir)
      const holder = spawnChild('hold-lock', stateDir, undefined, readyFile)
      await waitForFile(readyFile)

      const waiter = spawnChild('snapshot', stateDir, undefined, waiterReadyFile, waiterGoFile)
      let waiterSettled = false
      let waiterError: string | undefined
      const waiting = finishChild(waiter, 5_000)
        .catch((error) => {
          waiterError = error instanceof Error ? error.message : String(error)
          throw error
        })
        .finally(() => {
          waiterSettled = true
        })
      await waitForFile(waiterReadyFile)
      writeFileSync(waiterGoFile, 'go')
      // Quiet period for a negative check: while the holder keeps the lock the waiter must not
      // finish. Nothing signals "still blocked", so the window only has to outlast the child's
      // 5 ms gate poll and one lock attempt.
      await new Promise((resolve) => setTimeout(resolve, 100))
      expect(waiterSettled, waiterError).toBe(false)
      holder.kill('SIGKILL')
      await holder.exited
      children.delete(holder)

      const snapshot = (await waiting) as { revision: string }
      expect(typeof snapshot.revision).toBe('string')
    } finally {
      rmSync(dataDir, { recursive: true, force: true })
    }
  })

  test('preserves whole preferences and fences stale tokens across process crashes', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'adea-preferences-crash-windows-'))
    const stateDir = join(dataDir, 'desktop-state')
    mkdirSync(stateDir, { recursive: true })
    try {
      const initial = (await runChild('snapshot', stateDir)) as { revision: string }
      const firstSave = (await runChild('compare-save', stateDir, {
        revision: initial.revision,
        preferences: { generation: 'before' },
      })) as { revision: string; updated: boolean }
      expect(firstSave.updated).toBe(true)

      const beforeRevisionCrash = (await runChild('snapshot', stateDir)) as {
        revision: string
        preferences: unknown
      }
      const revisionReady = join(dataDir, 'revision-persisted')
      const revisionWriter = spawnChild(
        'crash-after-revision',
        stateDir,
        { revision: beforeRevisionCrash.revision, preferences: { generation: 'after-revision' } },
        revisionReady
      )
      await waitForFile(revisionReady)
      await killAndReap(revisionWriter)

      const afterRevisionCrash = (await runChild('snapshot', stateDir)) as {
        revision: string
        preferences: unknown
      }
      expect(afterRevisionCrash.revision).not.toBe(beforeRevisionCrash.revision)
      expect(afterRevisionCrash.preferences).toEqual({ generation: 'before' })
      expect(
        await runChild('compare-save', stateDir, {
          revision: beforeRevisionCrash.revision,
          preferences: { generation: 'stale' },
        })
      ).toEqual({ updated: false, revision: afterRevisionCrash.revision })

      const preferencesReady = join(dataDir, 'preferences-persisted')
      const preferencesWriter = spawnChild(
        'crash-after-preferences',
        stateDir,
        { revision: afterRevisionCrash.revision, preferences: { generation: 'after-preferences' } },
        preferencesReady
      )
      await waitForFile(preferencesReady)
      await killAndReap(preferencesWriter)

      const afterPreferencesCrash = (await runChild('snapshot', stateDir)) as {
        revision: string
        preferences: unknown
      }
      expect(afterPreferencesCrash.revision).not.toBe(afterRevisionCrash.revision)
      expect(afterPreferencesCrash.preferences).toEqual({ generation: 'after-preferences' })
      expect(
        await runChild('compare-save', stateDir, {
          revision: afterRevisionCrash.revision,
          preferences: { generation: 'stale-after-preferences' },
        })
      ).toEqual({ updated: false, revision: afterPreferencesCrash.revision })
    } finally {
      rmSync(dataDir, { recursive: true, force: true })
    }
  })
})
