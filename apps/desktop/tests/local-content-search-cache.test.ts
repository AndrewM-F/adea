import { afterEach, describe, expect, spyOn, test } from 'bun:test'
import * as crypto from 'node:crypto'
import * as fs from 'node:fs'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createCommandSurface } from '../shell/src/commands'
import { createWorkspaceCleanup } from '../shell/src/workspace-cleanup'

const roots: string[] = []
const scratch = () => {
  const root = mkdtempSync(join(tmpdir(), 'adea-local-search-cache-'))
  roots.push(root)
  return root
}
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

const idFor = (value: number) => value.toString(16).padStart(32, '0')
const WORKSPACE = 'workspace-a'

function createInput(contentId: string, plaintext: string, workspaceId = WORKSPACE) {
  return {
    input: {
      contentId,
      workspaceId,
      plaintext,
      contentType: 'private_field',
      sensitivity: 'restricted',
      storagePolicy: 'local_authority',
      synchronizationPolicy: 'local_only',
    },
  }
}

async function invoke(
  surface: ReturnType<typeof createCommandSurface>,
  command: string,
  args?: Record<string, unknown>
) {
  return await surface(command, args)
}

async function createRecord(
  surface: ReturnType<typeof createCommandSurface>,
  contentId: string,
  plaintext: string,
  workspaceId = WORKSPACE
) {
  const created = await invoke(
    surface,
    'local_content_create',
    createInput(contentId, plaintext, workspaceId)
  )
  expect(created).toMatchObject({ ok: true })
}

async function search(
  surface: ReturnType<typeof createCommandSurface>,
  query: string,
  workspaceId = WORKSPACE,
  limit?: number
) {
  const result = (await invoke(surface, 'local_content_search', {
    input: { workspaceId, query, ...(limit === undefined ? {} : { limit }) },
  })) as { ok: true; value: Array<Record<string, unknown>> } | { ok: false; error: string }
  expect(result.ok).toBe(true)
  return (result as { ok: true; value: Array<Record<string, unknown>> }).value
}

describe('local-content search cache', () => {
  test('reuses folded text and snippets across warm searches with zero reads or decrypts', async () => {
    const root = scratch()
    const surface = createCommandSurface(root, { authorizedWorkspaceId: () => WORKSPACE })
    const records = [
      ['alpha first café', 'Café'],
      ['BETA second STRASSE', 'Straße Σοφία'],
      ['gamma third ' + 'x'.repeat(300), 'long snippet'],
      ['delta — Ελληνικά', 'ΣΟΦΊΑ'],
    ] as const
    for (const [index, [first, second]] of records.entries()) {
      await createRecord(surface, idFor(index + 1), `${first} ${second}`)
    }
    // Prime every record's folded text with a query that matches none of them.
    expect(await search(surface, 'no-record-matches-this')).toEqual([])

    let reads = 0
    let decrypts = 0
    const read = fs.readFileSync
    const decipher = crypto.createDecipheriv
    const readSpy = spyOn(fs, 'readFileSync').mockImplementation(((...args: unknown[]) => {
      reads += 1
      return (read as (...values: unknown[]) => unknown)(...args)
    }) as typeof fs.readFileSync)
    const decipherSpy = spyOn(crypto, 'createDecipheriv').mockImplementation(((
      ...args: unknown[]
    ) => {
      decrypts += 1
      return (decipher as (...values: unknown[]) => unknown)(...args)
    }) as typeof crypto.createDecipheriv)
    try {
      const repeated = [
        await search(surface, 'ALPHA'),
        await search(surface, 'alpha'),
        await search(surface, 'café'),
        await search(surface, 'CAFÉ'),
        await search(surface, 'σοφια'),
        await search(surface, 'σοφία'),
        await search(surface, 'no-record-matches-this'),
        await search(surface, 'x', WORKSPACE, 1),
      ]
      expect(repeated[0]).toEqual(repeated[1])
      expect(repeated[0]!.map((entry) => entry.contentId)).toEqual([idFor(1)])
      expect(repeated[0]![0]!.snippet).toBe('alpha first café Café')
      expect(repeated[2]).toEqual(repeated[3])
      expect(repeated[4]).toEqual([]) // no accent stripping: `σοφια` is not `σοφία`
      expect(repeated[5].map((entry) => entry.contentId)).toEqual([idFor(2), idFor(4)])
      expect(repeated[6]).toEqual([])
      expect(repeated[7]).toHaveLength(1)
      // `slice(0, 160)` is preserved for a record longer than one snippet.
      expect(repeated[7]![0]!.snippet).toBe(`gamma third ${'x'.repeat(300)}`.slice(0, 160))
      expect(reads).toBe(0)
      expect(decrypts).toBe(0)
    } finally {
      readSpy.mockRestore()
      decipherSpy.mockRestore()
    }
  })

  test('preserves index order, page limit, snippet, unicode folding and absent optional metadata', async () => {
    const root = scratch()
    let active = WORKSPACE
    const surface = createCommandSurface(root, { authorizedWorkspaceId: () => active })
    await createRecord(surface, idFor(10), 'first match')
    await createRecord(surface, idFor(3), 'second match with a much longer body'.slice(0, 20))
    await createRecord(surface, idFor(7), 'third match')
    active = 'workspace-b'
    await createRecord(surface, idFor(9), 'fourth match', 'workspace-b')
    active = WORKSPACE
    expect(await search(surface, 'MATCH')).toEqual(
      [idFor(10), idFor(3), idFor(7)].map((contentId) => ({
        contentId,
        contentType: 'private_field',
        messageId: undefined,
        taskId: undefined,
        snippet:
          contentId === idFor(10)
            ? 'first match'
            : contentId === idFor(3)
              ? 'second match with a '
              : 'third match',
      }))
    )
    expect((await search(surface, 'match', WORKSPACE, 2)).map((entry) => entry.contentId)).toEqual([
      idFor(10),
      idFor(3),
    ])
    active = 'workspace-b'
    expect(await search(surface, 'match', 'workspace-b')).toHaveLength(1)
    active = WORKSPACE
  })

  test('invalidates one updated record, deletes removed ones and sees cross-surface writes', async () => {
    const root = scratch()
    const surface = createCommandSurface(root, { authorizedWorkspaceId: () => WORKSPACE })
    await createRecord(surface, idFor(1), 'alpha original')
    await createRecord(surface, idFor(2), 'alpha sibling')

    expect((await search(surface, 'alpha')).map((entry) => entry.contentId)).toEqual([
      idFor(1),
      idFor(2),
    ])
    expect((await search(surface, 'omega')).map((entry) => entry.contentId)).toEqual([])

    const updated = await invoke(surface, 'local_content_update', {
      input: {
        contentId: idFor(1),
        workspaceId: WORKSPACE,
        expectedRevision: 1,
        plaintext: 'omega revised',
      },
    })
    expect(updated).toMatchObject({ ok: true })
    expect(await search(surface, 'alpha')).toEqual([
      expect.objectContaining({ contentId: idFor(2), snippet: 'alpha sibling' }),
    ])
    expect(await search(surface, 'omega')).toEqual([
      expect.objectContaining({ contentId: idFor(1), snippet: 'omega revised' }),
    ])

    // A second command surface writes while the first one has warm caches.
    const other = createCommandSurface(root, { authorizedWorkspaceId: () => WORKSPACE })
    expect(
      await invoke(other, 'local_content_update', {
        input: {
          contentId: idFor(2),
          workspaceId: WORKSPACE,
          expectedRevision: 1,
          plaintext: 'cross-surface token',
        },
      })
    ).toMatchObject({ ok: true })
    expect(await search(surface, 'token')).toEqual([
      expect.objectContaining({ contentId: idFor(2), snippet: 'cross-surface token' }),
    ])
    expect(await search(surface, 'alpha')).toEqual([])

    expect(
      await invoke(surface, 'local_content_delete', {
        input: { contentId: idFor(1), workspaceId: WORKSPACE, expectedRevision: 2 },
      })
    ).toMatchObject({ ok: true })
    expect(await search(surface, 'omega')).toEqual([])
  })

  test('one record update re-reads only that record, not the warm store', async () => {
    const root = scratch()
    const surface = createCommandSurface(root, { authorizedWorkspaceId: () => WORKSPACE })
    for (let index = 1; index <= 8; index += 1)
      await createRecord(surface, idFor(index), `original record ${index}`)
    expect(await search(surface, 'no-record-matches-this')).toEqual([])
    expect(
      await invoke(surface, 'local_content_update', {
        input: {
          contentId: idFor(3),
          workspaceId: WORKSPACE,
          expectedRevision: 1,
          plaintext: 'updated omega token',
        },
      })
    ).toMatchObject({ ok: true })

    let reads = 0
    let decrypts = 0
    const read = fs.readFileSync
    const decipher = crypto.createDecipheriv
    const readSpy = spyOn(fs, 'readFileSync').mockImplementation(((...args: unknown[]) => {
      reads += 1
      return (read as (...values: unknown[]) => unknown)(...args)
    }) as typeof fs.readFileSync)
    const decipherSpy = spyOn(crypto, 'createDecipheriv').mockImplementation(((
      ...args: unknown[]
    ) => {
      decrypts += 1
      return (decipher as (...values: unknown[]) => unknown)(...args)
    }) as typeof crypto.createDecipheriv)
    try {
      expect(await search(surface, 'omega')).toEqual([
        expect.objectContaining({ contentId: idFor(3), snippet: 'updated omega token' }),
      ])
      expect(reads).toBeLessThanOrEqual(2)
      expect(decrypts).toBe(1)
      expect(await search(surface, 'original')).toHaveLength(7)
      expect(reads).toBeLessThanOrEqual(2)
      expect(decrypts).toBe(1)
    } finally {
      readSpy.mockRestore()
      decipherSpy.mockRestore()
    }
  })

  test('does not serve cached text for a missing or externally replaced sealed file', async () => {
    const root = scratch()
    const surface = createCommandSurface(root, { authorizedWorkspaceId: () => WORKSPACE })
    await createRecord(surface, idFor(1), 'cached alpha')
    await createRecord(surface, idFor(2), 'replacement beta')
    expect((await search(surface, 'alpha')).map((entry) => entry.contentId)).toEqual([idFor(1)])

    const contentDir = join(root, 'local-content')
    rmSync(join(contentDir, `${idFor(1)}.sealed`))
    expect(await search(surface, 'alpha')).toEqual([])

    // Replace one record's sealed ciphertext in place: identity changes, so its text is re-read.
    const replacement = readFileSync(join(contentDir, `${idFor(2)}.sealed`), 'utf8')
    writeFileSync(join(contentDir, `${idFor(1)}.sealed`), replacement, { mode: 0o600 })
    expect(await search(surface, 'replacement')).toEqual([
      expect.objectContaining({ contentId: idFor(1), snippet: 'replacement beta' }),
      expect.objectContaining({ contentId: idFor(2), snippet: 'replacement beta' }),
    ])
  })

  test('a cleanup fence clears cached search text before refusing', async () => {
    const root = scratch()
    let fenced = false
    const surface = createCommandSurface(root, {
      authorizedWorkspaceId: () => WORKSPACE,
      assertWorkspaceActive: () => {
        if (fenced) throw new Error('workspace_cleanup_pending')
      },
    })
    await createRecord(surface, idFor(1), 'fence alpha')
    expect(await search(surface, 'no-record-matches-this')).toEqual([])
    fenced = true
    expect(
      await invoke(surface, 'local_content_search', {
        input: { workspaceId: WORKSPACE, query: 'alpha' },
      })
    ).toEqual({ ok: false, error: 'workspace_cleanup_pending' })
    fenced = false

    let reads = 0
    const read = fs.readFileSync
    const readSpy = spyOn(fs, 'readFileSync').mockImplementation(((...args: unknown[]) => {
      reads += 1
      return (read as (...values: unknown[]) => unknown)(...args)
    }) as typeof fs.readFileSync)
    try {
      expect(await search(surface, 'alpha')).toHaveLength(1)
      // The index snapshot stays valid; the cleared sealed-text cache is rebuilt from disk.
      expect(reads).toBeGreaterThan(0)
    } finally {
      readSpy.mockRestore()
    }
  })
})

test('a real cleanup prepare and cancel evicts search text without invoking the paused surface', async () => {
  const root = scratch()
  const scope = {
    accountId: 'fixture',
    workspaceId: '00000000-0000-4000-8000-00000000000a',
    runtimeNodeId: 'fixture',
  }
  const credential = { kind: 'temporary' as const, credential: 'fixture-only' }
  const surface = createCommandSurface(root, { authorizedWorkspaceId: () => scope.workspaceId })
  let state: 'active' | 'deleted' = 'active'
  const effects: string[] = []
  const cleanup = createWorkspaceCleanup({
    dataDir: root,
    currentScope: () => scope,
    verify: async () => state,
    assertIdle: async () => {},
    planData: () => {},
    onFence: () => {
      effects.push('fence')
      surface.clearLocalContentSearchCache()
    },
    archiveSessions: () => {
      effects.push('archive')
    },
    purgeData: () => {
      effects.push('purge')
    },
    forgetWorkspace: () => {
      effects.push('forget')
    },
  })
  await createRecord(surface, idFor(1), 'fixture alpha', scope.workspaceId)
  await search(surface, 'alpha', scope.workspaceId)
  const ticket = await cleanup.prepare(scope.workspaceId, credential)
  expect(cleanup.isPaused(scope)).toBe(true)
  // The production invoke wrapper refuses at this point, before the surface is entered.
  await cleanup.cancel(ticket.operationId, credential)
  expect(cleanup.isPaused(scope)).toBe(false)
  const decrypt = crypto.createDecipheriv
  const spy = spyOn(crypto, 'createDecipheriv').mockImplementation(decrypt)
  try {
    expect(await search(surface, 'alpha', scope.workspaceId)).toHaveLength(1)
    expect(spy).toHaveBeenCalledTimes(1)
    expect(await search(surface, 'alpha', scope.workspaceId)).toHaveLength(1)
    expect(spy).toHaveBeenCalledTimes(1)
  } finally {
    spy.mockRestore()
  }
  expect(effects).toEqual(['fence'])
  effects.length = 0
  const next = await cleanup.prepare(scope.workspaceId, credential)
  state = 'deleted'
  await cleanup.commit(next.operationId, credential)
  // The commit re-evicts before any destructive callback, including recovery from a prepared receipt.
  expect(effects).toEqual(['fence', 'fence', 'archive', 'purge', 'forget'])
  expect(cleanup.isPaused(scope)).toBe(true)
})
