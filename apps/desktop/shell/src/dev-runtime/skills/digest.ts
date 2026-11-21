// Content digests for a skill folder, from bytes already read. Pure, so the order and encoding are
// fixed by tests without a file system.
//
// `skillDigest` is the upstream `skills` lock hash (`computedHash` in `skills-lock.json`): files
// sorted by their `/`-separated path bytes, each hashed as `path \0 length \0 bytes`, with CRLF
// line endings normalised in text files and `metadata.json`, `.git`, `__pycache__` and
// `__pypackages__` left out. Matching it means a lock entry recorded exactly these bytes.
// `gitTreeDigest` is the git tree object id of the folder, which the global lock records for
// GitHub sources.
import { createHash } from 'node:crypto'

export type SkillFile = Readonly<{
  /** Relative to the skill folder, `/`-separated. */
  path: string
  bytes: Uint8Array
  executable?: boolean
}>

const EXCLUDED_FILES = new Set(['metadata.json'])
const EXCLUDED_DIRS = new Set(['.git', '__pycache__', '__pypackages__'])

/** Whether upstream leaves this relative path out of the lock hash. */
export function isDigestExcluded(path: string): boolean {
  const parts = path.split('/').filter(Boolean)
  return parts.some((part, index) =>
    index < parts.length - 1 ? EXCLUDED_DIRS.has(part) : EXCLUDED_FILES.has(part)
  )
}

function normalizeLineEndings(bytes: Uint8Array): Uint8Array {
  const buffer = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  if (buffer.includes(0) || !buffer.includes('\r\n')) return bytes
  return Buffer.from(buffer.toString('latin1').replaceAll('\r\n', '\n'), 'latin1')
}

export function skillDigest(files: readonly SkillFile[]): string {
  const entries = files
    .filter((file) => !isDigestExcluded(file.path))
    .map((file) => ({
      path: Buffer.from(file.path, 'utf8'),
      bytes: normalizeLineEndings(file.bytes),
    }))
    .toSorted((a, b) => Buffer.compare(a.path, b.path))
  const hash = createHash('sha256')
  for (const { path, bytes } of entries) {
    hash.update(path)
    hash.update('\0')
    hash.update(String(bytes.byteLength))
    hash.update('\0')
    hash.update(bytes)
  }
  return hash.digest('hex')
}

type TreeNode = { files: Map<string, SkillFile>; dirs: Map<string, TreeNode> }

function gitObject(kind: 'blob' | 'tree', body: Uint8Array): Buffer {
  return createHash('sha1').update(`${kind} ${body.byteLength}\0`).update(body).digest()
}

function treeId(node: TreeNode): Buffer {
  const rows: { sortKey: string; bytes: Buffer }[] = []
  for (const [name, file] of node.files) {
    const mode = file.executable ? '100755' : '100644'
    rows.push({
      sortKey: name,
      bytes: Buffer.concat([
        Buffer.from(`${mode} ${name}\0`, 'utf8'),
        gitObject('blob', file.bytes),
      ]),
    })
  }
  for (const [name, child] of node.dirs) {
    // Git sorts a tree entry as if its name ended with `/`.
    rows.push({
      sortKey: `${name}/`,
      bytes: Buffer.concat([Buffer.from(`40000 ${name}\0`, 'utf8'), treeId(child)]),
    })
  }
  rows.sort((a, b) => Buffer.compare(Buffer.from(a.sortKey), Buffer.from(b.sortKey)))
  return gitObject('tree', Buffer.concat(rows.map((row) => row.bytes)))
}

/** The git tree id of the folder holding these files (regular files only, no exclusions). */
export function gitTreeDigest(files: readonly SkillFile[]): string {
  const root: TreeNode = { files: new Map(), dirs: new Map() }
  for (const file of files) {
    const parts = file.path.split('/').filter(Boolean)
    let node = root
    for (const part of parts.slice(0, -1)) {
      let child = node.dirs.get(part)
      if (!child) {
        child = { files: new Map(), dirs: new Map() }
        node.dirs.set(part, child)
      }
      node = child
    }
    const name = parts.at(-1)
    if (name) node.files.set(name, file)
  }
  return treeId(root).toString('hex')
}
