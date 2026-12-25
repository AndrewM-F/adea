// Approved project roots on SSH machines, and the only way a remote path is
// reached.
//
// A person approves a root (a directory on one machine) explicitly. Every
// later remote path is a root id plus a relative path, resolved ON THE REMOTE
// through the machine's own exec, and must stay under the root as that machine
// sees it: `..` is refused, and every component that exists must not be a
// symlink (a link inside a root is never followed out of it). The root itself
// is re-resolved each time and must still be the directory that was approved.
// Git reads run remotely against the resolved directory with hooks, fsmonitor,
// pagers and external diff programs off, and only when the repository's git
// directory lies inside the root.
//
// Limit stated plainly: the check and the use are separate remote calls, so a
// process on the machine that swaps a directory for a link between them can
// still win that race. The local worktree service has no such window because it
// holds file descriptors; over ssh there is nothing to hold.
import { createHash, randomUUID } from 'node:crypto'

import { sshFolderHostId, type FolderHostId } from '../../../../../packages/types/src/machine-host'
import { parseGitRemoteConfig } from '../../../../../packages/types/src/project-folders'
import { openStateFile } from '../state-file'
import type { Machines } from './machines'

type MachineRoot = Readonly<{
  id: string
  machine: string
  /** The canonical directory on the machine. */
  path: string
  label: string
  addedAt: string
  /**
   * The session a terminal under this root belongs to. A root has no project session, so the host
   * derives one from the root's id: the same root always has the same one, and removing the root
   * ends it.
   */
  runtimeSessionId: string
  /** The machine the root is on as a folder host id (`ssh:<machine>`); derived, never stored. */
  hostId: FolderHostId
  /**
   * The machine was removed after this folder was approved. The folder stays listed, so what
   * belongs to it is kept, but nothing reaches it until a person approves it again.
   */
  needsApproval?: true
}>

/** A UUID derived from the root's id: no randomness, so it survives restarts without being stored. */
function locationSessionId(rootId: string): string {
  const hex = createHash('sha256').update(`adea.location:${rootId}`).digest('hex')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`
}

export type RootErrorCode =
  | 'unknown_root'
  | 'needs_approval'
  | 'root_missing'
  | 'root_changed'
  | 'path_escape'
  | 'symlink_rejected'
  | 'not_a_directory'
  | 'not_a_file'
  | 'not_git_repo'
  | 'gitdir_unproven'
  | 'unavailable'

export class RootError extends Error {
  readonly code: RootErrorCode
  constructor(code: RootErrorCode, message: string) {
    super(message)
    this.name = 'RootError'
    this.code = code
  }
}

type RemoteEntry = Readonly<{
  name: string
  kind: 'file' | 'directory' | 'symlink' | 'other'
}>

type RemoteGitStatus = Readonly<{
  branch: string | null
  entries: readonly { index: string; worktree: string; path: string }[]
}>

export type MachineRoots = {
  roots(machine?: string): readonly MachineRoot[]
  /**
   * Some approved roots could not be read, so a root id that is not listed may still be one a
   * person approved: nothing that belongs to it may be dropped.
   */
  incomplete(): boolean
  add(machine: string, path: string, label?: string): Promise<MachineRoot>
  remove(rootId: string): MachineRoot
  /** Closes every root on a machine that is gone, until each is approved again with `add`. */
  askAgain(machine: string): void
  /** The canonical absolute path of `relative` under the root, proven on the machine. */
  resolve(
    rootId: string,
    relative: string
  ): Promise<{ root: MachineRoot; path: string; kind: 'file' | 'directory' | 'other' | 'missing' }>
  listDirectory(rootId: string, relative: string): Promise<readonly RemoteEntry[]>
  readFile(rootId: string, relative: string): Promise<{ text: string; lines: number }>
  writeFile(rootId: string, relative: string, text: string): Promise<void>
  gitStatus(rootId: string, relative: string): Promise<RemoteGitStatus>
  gitDiff(
    rootId: string,
    relative: string,
    options?: { staged?: boolean; path?: string }
  ): Promise<{ diff: string; truncated: boolean }>
  /** The remotes of the repository at the root (`remote.<name>.url`); none when it has none. */
  gitRemotes(rootId: string): Promise<{ name: string; url: string }[]>
}

const DIFF_LIMIT = 1024 * 1024

// $1 = root as approved, $2 = path under it. Prints: R <canonical root>,
// then either E <reason> or K <kind> for the deepest part that exists.
const RESOLVE_SCRIPT = `
root=$1; rel=$2
case $root in /*) ;; *) echo "E bad_root"; exit 0;; esac
cd -P -- "$root" 2>/dev/null || { if [ -e "$root" ]; then echo "E not_dir"; else echo "E root_missing"; fi; exit 0; }
cur=$(pwd -P)
printf 'R %s\\n' "$cur"
IFS=/
set -f
for part in $rel; do
  case $part in ''|.) continue;; ..) echo "E dotdot"; exit 0;; esac
  cur="$cur/$part"
  if [ -L "$cur" ]; then echo "E symlink"; exit 0; fi
  if [ ! -e "$cur" ]; then echo "K missing"; exit 0; fi
done
if [ -d "$cur" ]; then echo "K dir"; elif [ -f "$cur" ]; then echo "K file"; else echo "K other"; fi
`

const LIST_SCRIPT = `
dir=$1
for f in "$dir"/* "$dir"/.[!.]* "$dir"/..?*; do
  if [ -L "$f" ]; then k=l; elif [ -e "$f" ]; then
    if [ -d "$f" ]; then k=d; elif [ -f "$f" ]; then k=f; else k=o; fi
  else continue; fi
  printf '%s\\t%s\\0' "$k" "\${f##*/}"
done
`

const GIT_SAFE = [
  '--no-pager',
  '--no-optional-locks',
  // A path names one file, also when its name holds wildcard characters.
  '--literal-pathspecs',
  '-c',
  'core.fsmonitor=false',
  '-c',
  'core.hooksPath=/dev/null',
  '-c',
  'core.pager=cat',
  '-c',
  'diff.external=',
  '-c',
  'protocol.allow=never',
  // A folder below a root may itself look like a bare repository; only its checkout's own is read.
  '-c',
  'safe.bareRepository=explicit',
]

// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f]/

function checkedRelative(relative: string): string {
  if (relative.length > 4096) throw new RootError('path_escape', 'the path is too long')
  if (relative.startsWith('/'))
    throw new RootError('path_escape', 'the path must be relative to the root')
  if (CONTROL.test(relative) || relative.includes('\\'))
    throw new RootError('path_escape', 'the path has characters a path may not have')
  const parts = relative.split('/').filter((part) => part !== '' && part !== '.')
  if (parts.includes('..')) throw new RootError('path_escape', 'the path leaves the root')
  return parts.join('/')
}

/** One stored entry as an approved root, or undefined when a field it needs is missing. */
function storedRoot(entry: unknown): MachineRoot | undefined {
  if (typeof entry !== 'object' || entry === null) return undefined
  const root = entry as Omit<MachineRoot, 'runtimeSessionId' | 'hostId'>
  for (const key of ['id', 'machine', 'path', 'label', 'addedAt'] as const)
    if (typeof root[key] !== 'string') return undefined
  if (root.id === '' || root.machine === '' || !root.path.startsWith('/')) return undefined
  return {
    ...root,
    runtimeSessionId: locationSessionId(root.id),
    hostId: sshFolderHostId(root.machine),
  }
}

export function createMachineRoots(input: { machines: Machines; storePath: string }): MachineRoots {
  const { machines } = input
  let roots: readonly MachineRoot[] = []
  /** Entries this build cannot use: never offered as approved, and written back as they were. */
  const unusable: unknown[] = []
  const file = openStateFile(input.storePath, {
    label: 'The list of approved folders on other machines',
    versionKey: 'schemaVersion',
    newest: 1,
  })
  if (file.value?.schemaVersion === 1 && Array.isArray(file.value.roots)) {
    const usable: MachineRoot[] = []
    for (const entry of file.value.roots as unknown[]) {
      const root = storedRoot(entry)
      if (root) usable.push(root)
      else unusable.push(entry)
    }
    roots = usable
    // Beside the roots, not in them: an older build refuses a root with a field it does not know.
    const asked = file.value.needsApproval
    if (Array.isArray(asked))
      roots = usable.map((root) =>
        asked.includes(root.id) ? { ...root, needsApproval: true } : root
      )
  } else if (file.value) file.markDamaged()

  /** Saves `next` and then uses it, so a change that could not be saved is not in effect. */
  function save(next: readonly MachineRoot[]): void {
    const asked = next.filter((root) => root.needsApproval).map((root) => root.id)
    file.write(
      JSON.stringify(
        {
          schemaVersion: 1,
          roots: [
            ...next.map(
              ({
                runtimeSessionId: _derived,
                hostId: _derivedHost,
                needsApproval: _asked,
                ...stored
              }) => stored
            ),
            ...unusable,
          ],
          ...(asked.length > 0 ? { needsApproval: asked } : {}),
        },
        null,
        2
      )
    )
    roots = next
  }

  function rootFor(rootId: string): MachineRoot {
    const found = roots.find((candidate) => candidate.id === rootId)
    if (!found) throw new RootError('unknown_root', 'that root is not approved')
    return found
  }

  async function prove(
    machine: string,
    root: string,
    relative: string
  ): Promise<{ canonicalRoot: string; kind: 'file' | 'directory' | 'other' | 'missing' }> {
    const checked = checkedRelative(relative)
    const result = await machines.exec(machine, {
      argv: ['/bin/sh', '-c', RESOLVE_SCRIPT, 'sh', root, checked],
      timeoutSeconds: 20,
    })
    if (result.code !== 0)
      throw new RootError(
        'unavailable',
        `the machine could not resolve the path (${result.stderr.trim() || result.code})`
      )
    let canonicalRoot = ''
    let kind: 'file' | 'directory' | 'other' | 'missing' | undefined
    for (const line of result.stdout.split('\n')) {
      const tag = line.slice(0, 2)
      const rest = line.slice(2)
      if (tag === 'R ') canonicalRoot = rest
      else if (tag === 'E ') {
        if (rest === 'symlink')
          throw new RootError('symlink_rejected', 'a link inside the root is not followed')
        if (rest === 'dotdot') throw new RootError('path_escape', 'the path leaves the root')
        if (rest === 'not_dir') throw new RootError('not_a_directory', 'a root must be a directory')
        if (rest === 'root_missing')
          throw new RootError('root_missing', 'the root is not there any more')
        throw new RootError('path_escape', 'the root is not a usable absolute path')
      } else if (tag === 'K ')
        kind = rest === 'dir' ? 'directory' : (rest as 'file' | 'other' | 'missing')
    }
    if (!canonicalRoot || !kind)
      throw new RootError('unavailable', 'the machine answered unexpectedly')
    return { canonicalRoot, kind }
  }

  const store: MachineRoots = {
    gitRemotes: (rootId) => gitRemotes(rootId),
    incomplete: () => unusable.length > 0 || file.lostRecords(),
    roots: (machine) => roots.filter((root) => machine === undefined || root.machine === machine),

    async add(machine, path, label) {
      if (!path.startsWith('/') || CONTROL.test(path) || path.length > 4096)
        throw new RootError('path_escape', 'a root is an absolute directory path')
      const proven = await prove(machine, path, '')
      if (proven.kind !== 'directory')
        throw new RootError('not_a_directory', 'a root must be a directory')
      if (proven.canonicalRoot === '/')
        throw new RootError('path_escape', 'the whole filesystem cannot be a root')
      const existing = roots.find(
        (root) => root.machine === machine && root.path === proven.canonicalRoot
      )
      if (existing?.needsApproval) {
        const { needsApproval: _asked, ...approved } = existing
        save(roots.map((root) => (root.id === existing.id ? approved : root)))
        return approved
      }
      if (existing) return existing
      const id = randomUUID()
      const root: MachineRoot = {
        id,
        runtimeSessionId: locationSessionId(id),
        hostId: sshFolderHostId(machine),
        machine,
        path: proven.canonicalRoot,
        label: label ?? proven.canonicalRoot.split('/').pop() ?? proven.canonicalRoot,
        addedAt: new Date().toISOString(),
      }
      save([...roots, root])
      return root
    },

    remove(rootId) {
      const root = rootFor(rootId)
      save(roots.filter((candidate) => candidate.id !== rootId))
      return root
    },

    askAgain(machine) {
      if (!roots.some((root) => root.machine === machine && !root.needsApproval)) return
      save(
        roots.map((root) => (root.machine === machine ? { ...root, needsApproval: true } : root))
      )
    },

    async resolve(rootId, relative) {
      const root = rootFor(rootId)
      if (root.needsApproval)
        throw new RootError(
          'needs_approval',
          `${root.label} was approved before its machine was removed. Allow it again in Your machines.`
        )
      const proven = await prove(root.machine, root.path, relative)
      if (proven.canonicalRoot !== root.path)
        throw new RootError('root_changed', 'the approved root is no longer the same directory')
      const checked = checkedRelative(relative)
      return {
        root,
        path: checked === '' ? root.path : `${root.path}/${checked}`,
        kind: proven.kind,
      }
    },

    async listDirectory(rootId, relative) {
      const resolved = await store.resolve(rootId, relative)
      if (resolved.kind !== 'directory')
        throw new RootError('not_a_directory', 'that is not a directory')
      const result = await machines.exec(resolved.root.machine, {
        argv: ['/bin/sh', '-c', LIST_SCRIPT, 'sh', resolved.path],
        timeoutSeconds: 20,
      })
      if (result.code !== 0) throw new RootError('unavailable', 'the directory could not be listed')
      const kinds = { d: 'directory', f: 'file', l: 'symlink', o: 'other' } as const
      return result.stdout
        .split('\0')
        .filter((entry) => entry !== '')
        .flatMap((entry) => {
          const tab = entry.indexOf('\t')
          const kind = kinds[entry.slice(0, tab) as keyof typeof kinds]
          return tab > 0 && kind ? [{ name: entry.slice(tab + 1), kind }] : []
        })
        .toSorted((left, right) => left.name.localeCompare(right.name))
    },

    async readFile(rootId, relative) {
      const resolved = await store.resolve(rootId, relative)
      if (resolved.kind !== 'file') throw new RootError('not_a_file', 'that is not a file')
      return machines.readFile(resolved.root.machine, resolved.path)
    },

    async writeFile(rootId, relative, text) {
      const resolved = await store.resolve(rootId, relative)
      if (resolved.kind === 'directory' || resolved.kind === 'other')
        throw new RootError('not_a_file', 'that is not a file')
      if (checkedRelative(relative) === '') throw new RootError('not_a_file', 'that is the root')
      await machines.writeFile(resolved.root.machine, resolved.path, text)
    },

    async gitStatus(rootId, relative) {
      const { root, directory } = await gitDirectory(rootId, relative)
      const result = await git(root.machine, directory, [
        'status',
        '--porcelain=v1',
        '-z',
        '--branch',
      ])
      const fields = result.stdout.split('\0').filter((field) => field !== '')
      let branch: string | null = null
      const entries: { index: string; worktree: string; path: string }[] = []
      for (let index = 0; index < fields.length; index += 1) {
        const field = fields[index]!
        if (field.startsWith('## ')) {
          const head = field.slice(3).replace(/^No commits yet on /, '')
          branch = head === 'HEAD (no branch)' ? null : head.split('...')[0]!.split(' ')[0]!
        } else if (field.length > 3) {
          entries.push({ index: field[0]!, worktree: field[1]!, path: field.slice(3) })
          // A rename or copy is followed by the path it came from, as a field of its own.
          if (/[RC]/.test(field.slice(0, 2))) index += 1
        }
      }
      return { branch, entries }
    },

    async gitDiff(rootId, relative, options = {}) {
      const { root, directory } = await gitDirectory(rootId, relative)
      const pathspec = options.path === undefined ? [] : ['--', checkedRelative(options.path)]
      const result = await git(root.machine, directory, [
        'diff',
        ...(options.staged ? ['--cached'] : []),
        '--no-ext-diff',
        '--no-textconv',
        '--no-color',
        // A machine's own `diff.mnemonicPrefix` or `diff.noprefix` would change the file names.
        '--src-prefix=a/',
        '--dst-prefix=b/',
        ...pathspec,
      ])
      return result.stdout.length > DIFF_LIMIT
        ? { diff: result.stdout.slice(0, DIFF_LIMIT), truncated: true }
        : { diff: result.stdout, truncated: false }
    },
  }

  async function gitRemotes(rootId: string): Promise<{ name: string; url: string }[]> {
    const { root, directory } = await gitDirectory(rootId, '')
    const result = await git(root.machine, directory, [
      'config',
      '--get-regexp',
      '^remote\\..*\\.url$',
    ])
    // Exit 1 is git config's "no such key": a repository with no remote.
    if (result.code === 1) return []
    if (result.code !== 0) throw new RootError('unavailable', 'the remotes could not be read')
    return parseGitRemoteConfig(result.stdout)
  }
  function git(machine: string, directory: string, argv: readonly string[]) {
    return machines.exec(machine, {
      argv: ['git', '-C', directory, ...GIT_SAFE, ...argv],
      timeoutSeconds: 30,
      env: { GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0' },
    })
  }

  async function gitDirectory(rootId: string, relative: string) {
    const resolved = await store.resolve(rootId, relative)
    if (resolved.kind !== 'directory')
      throw new RootError('not_a_directory', 'that is not a directory')
    const probe = await git(resolved.root.machine, resolved.path, [
      'rev-parse',
      '--show-toplevel',
      '--absolute-git-dir',
    ])
    if (probe.code !== 0)
      throw new RootError('not_git_repo', 'that directory is not in a git repository')
    const [toplevel, gitDir] = probe.stdout.split('\n')
    const within = (candidate: string | undefined) =>
      candidate !== undefined &&
      (candidate === resolved.root.path || candidate.startsWith(`${resolved.root.path}/`))
    if (!within(toplevel) || !within(gitDir))
      throw new RootError(
        'gitdir_unproven',
        'the repository or its git directory is outside the approved root'
      )
    return { root: resolved.root, directory: resolved.path }
  }

  return store
}
