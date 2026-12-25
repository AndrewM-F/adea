import { afterEach, expect, test } from 'bun:test'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createCommandSurface } from '../shell/src/commands'

const id = 'a'.repeat(32)
const createInput = {
  contentId: id,
  workspaceId: 'workspace-a',
  plaintext: 'synthetic private content',
  contentType: 'task_objective',
  sensitivity: 'restricted',
  storagePolicy: 'local_authority',
  synchronizationPolicy: 'local_only',
}

test('native content follows the shell workspace and refuses stale mutations without changing files', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'adea-local-scope-test-'))
  let active: string | undefined = 'workspace-a'
  const invoke = createCommandSurface(dir, { authorizedWorkspaceId: () => active })
  expect(await invoke('local_content_create', { input: createInput })).toMatchObject({ ok: true })
  const indexFile = join(dir, 'local-content', 'index.json')
  const cipherFile = join(dir, 'local-content', `${id}.sealed`)
  const indexBefore = readFileSync(indexFile, 'utf8')
  const cipherBefore = readFileSync(cipherFile, 'utf8')
  expect(
    await invoke('local_content_create', { input: { ...createInput, plaintext: 'replacement' } })
  ).toMatchObject({ ok: false })
  expect(readFileSync(indexFile, 'utf8')).toBe(indexBefore)
  expect(readFileSync(cipherFile, 'utf8')).toBe(cipherBefore)

  active = 'workspace-b'
  expect(
    await invoke('local_content_read', { input: { contentId: id, workspaceId: 'workspace-b' } })
  ).toMatchObject({ ok: false })
  expect(
    await invoke('local_content_search', { input: { workspaceId: 'workspace-a', query: '' } })
  ).toMatchObject({ ok: false })
  expect(
    await invoke('local_content_create', { input: { ...createInput, contentId: 'b'.repeat(32) } })
  ).toMatchObject({ ok: false })
  for (const command of ['local_content_update', 'local_content_delete']) {
    expect(
      await invoke(command, {
        input: {
          contentId: id,
          workspaceId: 'workspace-b',
          expectedRevision: 1,
          plaintext: 'forged',
        },
      })
    ).toMatchObject({ ok: false })
  }
  active = undefined
  expect(
    await invoke('local_content_read', { input: { contentId: id, workspaceId: 'workspace-a' } })
  ).toMatchObject({ ok: false })
  active = 'workspace-a'
  expect(
    await invoke('local_content_update', {
      input: { contentId: id, workspaceId: active, expectedRevision: 2, plaintext: 'stale' },
    })
  ).toMatchObject({ ok: false })
  expect(
    await invoke('local_content_delete', {
      input: { contentId: id, workspaceId: active, expectedRevision: 2 },
    })
  ).toMatchObject({ ok: false })
  for (const expectedRevision of [undefined, 0, -1, 1.5, '1']) {
    expect(
      await invoke('local_content_update', {
        input: { contentId: id, workspaceId: active, expectedRevision, plaintext: 'invalid' },
      })
    ).toMatchObject({ ok: false })
  }
  expect(readFileSync(indexFile, 'utf8')).toBe(indexBefore)
  expect(readFileSync(cipherFile, 'utf8')).toBe(cipherBefore)
  expect(
    await invoke('local_content_read', { input: { contentId: id, workspaceId: active } })
  ).toMatchObject({ ok: true, value: { plaintext: createInput.plaintext } })
})

test('authorized workspace can update and delete at the current revision', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'adea-local-scope-ok-'))
  const invoke = createCommandSurface(dir, { authorizedWorkspaceId: () => 'workspace-a' })
  expect(await invoke('local_content_create', { input: createInput })).toMatchObject({
    ok: true,
    value: { revision: 1 },
  })
  expect(
    await invoke('local_content_update', {
      input: {
        contentId: id,
        workspaceId: 'workspace-a',
        expectedRevision: 1,
        plaintext: 'updated',
      },
    })
  ).toMatchObject({ ok: true, value: { revision: 2 } })
  expect(
    await invoke('local_content_read', { input: { contentId: id, workspaceId: 'workspace-a' } })
  ).toMatchObject({ ok: true, value: { plaintext: 'updated' } })
  expect(
    await invoke('local_content_delete', {
      input: { contentId: id, workspaceId: 'workspace-a', expectedRevision: 2 },
    })
  ).toEqual({ ok: true, value: null })
  expect(
    await invoke('local_content_read', { input: { contentId: id, workspaceId: 'workspace-a' } })
  ).toEqual({ ok: true, value: null })
})

for (const operations of [
  ['update', 'update'],
  ['delete', 'delete'],
  ['update', 'delete'],
] as const) {
  test(`only one concurrent ${operations.join('/')} with one revision succeeds`, async () => {
    const dir = mkdtempSync(join(tmpdir(), 'adea-local-concurrent-'))
    const invoke = createCommandSurface(dir, { authorizedWorkspaceId: () => 'workspace-a' })
    expect(await invoke('local_content_create', { input: createInput })).toMatchObject({ ok: true })
    const otherInvoke = createCommandSurface(dir, { authorizedWorkspaceId: () => 'workspace-a' })
    const run = (operation: string, index: number) =>
      Promise.resolve().then(() =>
        (index === 0 ? invoke : otherInvoke)(`local_content_${operation}`, {
          input: {
            contentId: id,
            workspaceId: 'workspace-a',
            expectedRevision: 1,
            plaintext: 'replacement',
          },
        })
      )
    const results = await Promise.all(operations.map(run))
    expect(results.filter((result) => result.ok)).toHaveLength(1)
    expect(results.filter((result) => !result.ok)).toHaveLength(1)
  })
}

test('a ref stored with the pre-Adea synchronized policy reads as adea_e2ee_sync', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'adea-local-legacy-policy-test-'))
  const invoke = createCommandSurface(dir, { authorizedWorkspaceId: () => 'workspace-a' })
  const legacy = { ...createInput, synchronizationPolicy: 'agent_hq_e2ee_sync' }
  // New writes store the new spelling even when an older renderer sends the old one.
  expect(await invoke('local_content_create', { input: legacy })).toMatchObject({
    ok: true,
    value: { synchronizationPolicy: 'adea_e2ee_sync' },
  })
  // An index written by an earlier build still says agent_hq_e2ee_sync on disk.
  const indexFile = join(dir, 'local-content', 'index.json')
  const index = JSON.parse(readFileSync(indexFile, 'utf8'))
  index[id].synchronizationPolicy = 'agent_hq_e2ee_sync'
  writeFileSync(indexFile, JSON.stringify(index))
  expect(
    await invoke('local_content_read', { input: { contentId: id, workspaceId: 'workspace-a' } })
  ).toMatchObject({
    ok: true,
    value: {
      contentRef: { synchronizationPolicy: 'adea_e2ee_sync' },
      plaintext: 'synthetic private content',
    },
  })
  expect(
    await invoke('local_content_update', {
      input: { contentId: id, workspaceId: 'workspace-a', expectedRevision: 1, plaintext: 'next' },
    })
  ).toMatchObject({ ok: true, value: { synchronizationPolicy: 'adea_e2ee_sync', revision: 2 } })
  expect(JSON.parse(readFileSync(indexFile, 'utf8'))[id].synchronizationPolicy).toBe(
    'adea_e2ee_sync'
  )
})

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})
function start(dir: string) {
  let active = ''
  const surface = createCommandSurface(dir, { authorizedWorkspaceId: () => active })
  return (command: string, args: { input: { workspaceId: string; [key: string]: unknown } }) => {
    active = args.input.workspaceId
    return surface(command, args)
  }
}
const createdIn = async (
  invoke: ReturnType<typeof start>,
  contentId: string,
  workspaceId: string
) =>
  expect(
    await invoke('local_content_create', {
      input: { ...createInput, contentId, workspaceId, plaintext: `text of ${contentId[0]}` },
    })
  ).toMatchObject({ ok: true })

test('a delete stopped after its sealed file went is finished at the next start', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'adea-content-scope-'))
  dirs.push(dir)
  const kept = 'b'.repeat(32)
  const before = start(dir)
  await createdIn(before, id, 'workspace-a')
  await createdIn(before, kept, 'workspace-a')
  rmSync(join(dir, 'local-content', `${id}.sealed`))

  const invoke = start(dir)
  expect(
    await invoke('local_content_read', { input: { contentId: id, workspaceId: 'workspace-a' } })
  ).toEqual({ ok: true, value: null })
  expect(
    await invoke('local_content_read', { input: { contentId: kept, workspaceId: 'workspace-a' } })
  ).toMatchObject({ ok: true, value: { plaintext: 'text of b' } })
  await createdIn(invoke, id, 'workspace-a')
})

test('a damaged index gives every record back from its copy, deleted ones stay gone', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'adea-content-scope-'))
  dirs.push(dir)
  const other = 'b'.repeat(32)
  const gone = 'd'.repeat(32)
  const before = start(dir)
  await createdIn(before, id, 'workspace-a')
  await createdIn(before, other, 'workspace-b')
  await createdIn(before, gone, 'workspace-a')
  await before('local_content_delete', {
    input: { contentId: gone, workspaceId: 'workspace-a', expectedRevision: 1 },
  })
  writeFileSync(join(dir, 'local-content', 'index.json'), 'not json')

  const invoke = start(dir)
  const read = (contentId: string, workspaceId: string) =>
    invoke('local_content_read', { input: { contentId, workspaceId } })
  expect(await read(id, 'workspace-a')).toMatchObject({ value: { plaintext: 'text of a' } })
  expect(await read(other, 'workspace-b')).toMatchObject({ value: { plaintext: 'text of b' } })
  expect(await read(other, 'workspace-a')).toMatchObject({ ok: false })
  expect(await read(gone, 'workspace-a')).toEqual({ ok: true, value: null })
})

test('a damaged index with no copy gives back the records still whole in it, each to its own workspace', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'adea-content-scope-'))
  dirs.push(dir)
  const other = 'b'.repeat(32)
  const cut = 'c'.repeat(32)
  const gone = 'd'.repeat(32)
  const before = start(dir)
  await createdIn(before, id, 'workspace-a')
  await createdIn(before, gone, 'workspace-a')
  await createdIn(before, other, 'workspace-b')
  await createdIn(before, cut, 'workspace-a')
  const contentDir = join(dir, 'local-content')
  const text = readFileSync(join(contentDir, 'index.json'), 'utf8')
  writeFileSync(join(contentDir, 'index.json'), text.slice(0, text.indexOf(`"${cut}"`) + 60))
  rmSync(join(contentDir, `${gone}.sealed`))
  rmSync(join(contentDir, 'index-copy.json'))

  const invoke = start(dir)
  const read = (contentId: string, workspaceId: string) =>
    invoke('local_content_read', { input: { contentId, workspaceId } })
  expect(await read(id, 'workspace-a')).toMatchObject({
    ok: true,
    value: { plaintext: 'text of a' },
  })
  expect(await read(other, 'workspace-b')).toMatchObject({
    ok: true,
    value: { plaintext: 'text of b' },
  })
  // Another workspace's record stays its own, a lost record is nobody's, a deleted one stays gone.
  expect(await read(other, 'workspace-a')).toMatchObject({ ok: false })
  expect(await read(cut, 'workspace-a')).toEqual({ ok: true, value: null })
  expect(await read(gone, 'workspace-a')).toEqual({ ok: true, value: null })
  expect(existsSync(join(contentDir, `${cut}.sealed`))).toBe(true)
  // The next change saves them with it.
  await createdIn(invoke, 'e'.repeat(32), 'workspace-a')
  expect(
    Object.keys(JSON.parse(readFileSync(join(contentDir, 'index.json'), 'utf8'))).toSorted()
  ).toEqual([id, other, 'e'.repeat(32)].toSorted())
})
