// A disk that fills part way through a write takes some of the bytes and reports a short count, not
// an error. Every writer that replaces a file must notice, or the cut-off copy replaces the good one.
// `ulimit -f` gives a child process the same short write without filling a disk.
import { afterAll, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const scratch: string[] = []
afterAll(() => {
  for (const root of scratch) rmSync(root, { recursive: true, force: true })
})

const shell = (path: string) =>
  JSON.stringify(new URL(`../shell/src/${path}`, import.meta.url).href)
/** Larger than the child's one-block limit, so the write is cut off. */
const LARGE = `'x'.repeat(8192)`

/** Runs `program` where no file may grow past one block; answers how its write ended. */
function writeWithFullDisk(root: string, program: string): string {
  const child = Bun.spawnSync(
    ['bash', '-c', `trap '' XFSZ; ulimit -f 1; exec "$0" -e "$1"`, process.execPath, program],
    { env: { ...process.env, ROOT: root }, stdout: 'pipe', stderr: 'pipe' }
  )
  expect(child.stderr.toString()).toBe('')
  return child.stdout.toString()
}

const outcome = (write: string) => `
  const root = process.env.ROOT
  try { ${write}; process.stdout.write('returned') } catch { process.stdout.write('refused') }`

function folder(): string {
  const root = mkdtempSync(join(tmpdir(), 'adea-disk-full-'))
  scratch.push(root)
  return root
}

describe.skipIf(process.platform === 'win32')('a disk that fills during a write', () => {
  test('a shell state file keeps its previous content', () => {
    const root = folder()
    writeFileSync(join(root, 'state.json'), '{"kept":true}')
    const program = `import { writeFileAtomicSync } from ${shell('atomic-file.ts')}
      ${outcome(`writeFileAtomicSync(root + '/state.json', ${LARGE})`)}`
    expect(writeWithFullDisk(root, program)).toBe('refused')
    expect(readFileSync(join(root, 'state.json'), 'utf8')).toBe('{"kept":true}')
    expect(readdirSync(root)).toEqual(['state.json'])
  })

  test('a Dev Runtime store keeps its records', () => {
    const root = folder()
    const file = join(root, 'store', 'records.json')
    const kept = JSON.stringify({ schemaVersion: 1, savedAt: '', records: ['kept'] })
    mkdirSync(join(root, 'store'))
    writeFileSync(file, kept)
    const program = `import { createDurableJsonStore } from ${shell('dev-runtime/host-store.ts')}
      const store = createDurableJsonStore({
        file: process.env.ROOT + '/store/records.json', schemaVersion: 1, label: 'test' })
      ${outcome(`store.save([${LARGE}])`)}`
    expect(writeWithFullDisk(root, program)).toBe('refused')
    expect(readFileSync(file, 'utf8')).toBe(kept)
    expect(readdirSync(join(root, 'store'))).toEqual(['records.json'])
  })

  test('a file saved in the editor keeps its previous content', () => {
    const root = folder()
    writeFileSync(join(root, 'notes.txt'), 'kept')
    const program = `import { registerFilesRuntime } from ${shell('dev-runtime/files/register.ts')}
      import { directoryIdentity } from ${shell('dev-runtime/worktrees/identity.ts')}
      import { realpathSync } from 'node:fs'
      const canonicalRoot = realpathSync(process.env.ROOT)
      const rootIdentity = { ...directoryIdentity(canonicalRoot).identity }
      const handlers = new Map()
      registerFilesRuntime({
        authority: { registerCommandProvider: (name, handler) => handlers.set(name, handler) },
        scope: {},
        resolveWorktree: () => ({ canonicalRoot, rootIdentity, generation: 1, lifecycle: 'ready' }),
      })
      const path = { worktreeId: 'w', rootIdentity, relativePath: 'notes.txt' }
      const run = (operation, body) => handlers.get(operation)({
        operation, scope: {}, body: { worktreeId: 'w', path, ...body },
        resource: { kind: 'workspace_root', id: 'w', generation: 1 } }, {})
      const { identity } = await run('dev.files.stat', {})
      ${outcome(`await run('dev.files.write', { expectedIdentity: identity,
        content: new TextEncoder().encode(${LARGE}), eolPolicy: 'preserve' })`)}`
    expect(writeWithFullDisk(root, program)).toBe('refused')
    expect(readFileSync(join(root, 'notes.txt'), 'utf8')).toBe('kept')
    expect(readdirSync(root)).toEqual(['notes.txt'])
  })

  test('a synced file is not replaced by a cut-off copy', () => {
    const root = folder()
    writeFileSync(join(root, 'notes.txt'), 'kept')
    const program = `import { createFolderSyncRoot } from ${shell('dev-runtime/folder-sync/root.ts')}
      const hash = (text) => new Bun.CryptoHasher('sha256').update(text).digest('hex')
      const sync = createFolderSyncRoot({ root: process.env.ROOT, stagingDir: process.env.ROOT })
      const data = new TextEncoder().encode(${LARGE})
      ${outcome(`await sync.write({ upload: crypto.randomUUID(), offset: 0, data,
        size: data.byteLength, sha256: hash(data),
        target: { path: 'notes.txt', base: hash('kept') } })`)}`
    expect(writeWithFullDisk(root, program)).toBe('refused')
    expect(readFileSync(join(root, 'notes.txt'), 'utf8')).toBe('kept')
    expect(readdirSync(root)).toEqual(['notes.txt'])
  })
})
