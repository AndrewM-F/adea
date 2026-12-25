// #399 files/search provider acceptance over the real M10 gate: a production
// channel authority, a disposable worktree root, and commands that ride the
// full handshake → proof → dispatch path. Path containment, symlink/special
// refusal, CAS writes, and budget search behavior fail closed here.
import { createHmac, randomBytes } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

import { afterAll, beforeAll, describe, expect, test } from 'bun:test'

import {
  devCommandProofMessage,
  devOperationDefinitions,
  devOperationDecoders,
  type DevCommand,
  type DevOperation,
  type FileIdentity,
  type Scope,
} from '../../../packages/types/src/dev-runtime'

import { createChannelAuthority } from '../shell/src/dev-runtime/channel/authority'
import { analyzeBytes, registerFilesRuntime } from '../shell/src/dev-runtime/files/register'
import { directoryIdentity } from '../shell/src/dev-runtime/worktrees/identity'

const scope: Scope = {
  accountId: '00000000-0000-4000-8000-000000000001',
  workspaceId: '00000000-0000-4000-8000-000000000002',
  runtimeNodeId: '00000000-0000-4000-8000-000000000003',
}

const WORKTREE_ID = 'wt-files-fixture-0001'
let generation = 7
let roots: { root: string; identity: ReturnType<typeof directoryIdentity> } | undefined
const scratch: string[] = []

beforeAll(() => {
  const base = mkdtempSync(join(tmpdir(), 'adea-files-'))
  scratch.push(base)
  const root = join(realpathSync(base), 'worktree')
  mkdirSync(root)
  roots = { root, identity: directoryIdentity(root) }
})

afterAll(() => {
  for (const dir of scratch) rmSync(dir, { recursive: true, force: true })
})

function fixtureRoot(): string {
  if (!roots) throw new Error('fixture missing')
  return roots.root
}

function rootIdentityPinned(): FileIdentity {
  if (!roots) throw new Error('fixture missing')
  return { ...roots.identity.identity }
}

type CapturedStreamProvider = (session: {
  grant: import('../../../packages/types/src/dev-runtime').DevStreamGrant
  send: (frame: unknown) => void
  close: (code: string, reason?: string) => void
  onFrame?: (frame: unknown) => void
  onClose?: () => void
}) => void

function runtime(
  options: {
    lifecycle?: string
    resolve?: (id: string) => boolean
    protectedRoots?: readonly string[]
    managedSourceAuthorityRoot?: string
    rgPath?: string
    openPath?: (
      absolutePath: string,
      target?: Readonly<{ applicationId?: string; column?: number; line?: number }>
    ) => Promise<
      string | { label?: string; position?: { line: number; column: number } } | undefined
    >
    openApplications?: () => readonly Readonly<{ id: string; label: string }>[]
  } = {}
) {
  const authority = createChannelAuthority({
    shellHost: '127.0.0.1',
    shellOrigin: 'https://127.0.0.1:4789',
  })
  const registered = registerFilesRuntime({
    authority,
    scope,
    ...(options.protectedRoots ? { protectedRoots: options.protectedRoots } : {}),
    ...(options.openPath ? { openPath: options.openPath } : {}),
    ...(options.openApplications ? { openApplications: options.openApplications } : {}),
    resolveWorktree: (worktreeId) => {
      if (options.resolve && !options.resolve(worktreeId)) return undefined
      if (!roots) return undefined
      return {
        canonicalRoot: roots.root,
        rootIdentity: { ...roots.identity.identity },
        generation,
        lifecycle: options.lifecycle ?? 'ready',
        ...(options.managedSourceAuthorityRoot
          ? { managedSourceAuthorityRoot: options.managedSourceAuthorityRoot }
          : {}),
      }
    },
    rgPath: () => options.rgPath ?? 'rg',
  })
  return { authority, registered }
}

/** A registrar wired to a capturing gateway: stream providers register on it,
 *  and `handleAttach` drives the captured provider with a scripted session. */
function runtimeWithGateway(
  options: { lifecycle?: string; resolve?: (id: string) => boolean } = {}
) {
  const providers = new Map<string, CapturedStreamProvider>()
  const gateway = {
    registerStreamHandler: (protocol: string, provider: CapturedStreamProvider) => {
      providers.set(protocol, provider)
    },
  }
  const authority = createChannelAuthority({
    shellHost: '127.0.0.1',
    shellOrigin: 'https://127.0.0.1:4789',
  })
  const registered = registerFilesRuntime({
    authority,
    scope,
    gateway,
    resolveWorktree: (worktreeId) => {
      if (options.resolve && !options.resolve(worktreeId)) return undefined
      if (!roots) return undefined
      return {
        canonicalRoot: roots.root,
        rootIdentity: { ...roots.identity.identity },
        generation,
        lifecycle: options.lifecycle ?? 'ready',
      }
    },
    rgPath: () => 'rg',
  })
  return {
    authority,
    registered,
    streamProtocols: [...providers.keys()],
    provider: (protocol: string) => providers.get(protocol),
  }
}

function handshakeChannel(authority: ReturnType<typeof createChannelAuthority>) {
  const bootstrap = authority.issueLaunchBootstrap()
  const at = Date.now()
  const handshake = authority.handshake(
    {
      schemaVersion: 1,
      method: 'dev.runtime.handshake.v1',
      requestId: '00000000-0000-4000-8000-000000000010',
      bootstrap,
      supportedProtocolVersions: ['1'],
      nonce: 'dGhpcy1ub25jZS1oYXMtYXQtbGVhc3QtMTI4LWJpdHM',
      issuedAt: new Date(at - 1000).toISOString(),
      expiresAt: new Date(at + 30_000).toISOString(),
    },
    { trusted: true }
  )
  if (!handshake.ok) throw new Error('handshake refused')
  const secret = Buffer.from(handshake.clientSecret, 'base64url')
  return {
    identity: {
      channelId: handshake.channelId,
      clientCredentialId: handshake.clientCredentialId,
    },
    secret,
  }
}

function makeCommand(
  operation: DevOperation,
  body: Record<string, unknown>,
  resource?: { kind: string; id: string; generation: number }
): DevCommand {
  const definition = devOperationDefinitions[operation]
  const capabilities = [...definition.capabilities].toSorted((left, right) =>
    left < right ? -1 : left > right ? 1 : 0
  )
  return {
    schemaVersion: 1,
    operation,
    requestId: '00000000-0000-4000-8000-000000000011',
    // Fresh nonce per command: the gate rejects replayed nonces.
    nonce: Buffer.from(randomBytes(16)).toString('base64url'),
    issuedAt: new Date().toISOString(),
    expiresAt: new Date(Date.now() + 30_000).toISOString(),
    scope,
    capabilities,
    ...(resource ? { resource } : {}),
    body,
  }
}

async function execute(
  channel: ReturnType<typeof handshakeChannel>,
  authority: ReturnType<typeof createChannelAuthority>,
  command: DevCommand
) {
  const proof = createHmac('sha256', channel.secret)
    .update(
      devCommandProofMessage({
        channelId: channel.identity.channelId,
        clientCredentialId: channel.identity.clientCredentialId,
        command,
      }),
      'utf8'
    )
    .digest('base64url')
  return authority.execute(
    {
      channelId: channel.identity.channelId,
      clientCredentialId: channel.identity.clientCredentialId,
      command,
      proof,
    },
    { trusted: true }
  )
}

function wsPath(relativePath: string): Record<string, unknown> {
  return {
    worktreeId: WORKTREE_ID,
    rootIdentity: rootIdentityPinned(),
    relativePath,
  }
}

/** Pins one file's identity the way every other case in this suite does. */
async function identityOf(
  channel: ReturnType<typeof handshakeChannel>,
  authority: ReturnType<typeof createChannelAuthority>,
  relativePath: string
): Promise<FileIdentity> {
  const stat = await execute(
    channel,
    authority,
    makeCommand(
      'dev.files.stat',
      { worktreeId: WORKTREE_ID, path: wsPath(relativePath) },
      filesResource()
    )
  )
  if (!stat.ok) throw new Error(`stat failed for ${relativePath}`)
  return stat.value.identity as FileIdentity
}

function filesResource(expected = generation) {
  return { kind: 'workspace_root', id: WORKTREE_ID, generation: expected }
}

describe('files/search provider', () => {
  test('registers exactly the dev.files control and plan operations', () => {
    const { registered } = runtime()
    // Without a full-duplex gateway the bulk-stream halves stay unregistered
    // (composition reports them typed-unavailable).
    expect(registered.commands.toSorted()).toEqual(
      [
        'dev.files.copy',
        'dev.files.copyTreeCommit',
        'dev.files.copyTreePlan',
        'dev.files.create',
        'dev.files.delete',
        'dev.files.deleteTreeCommit',
        'dev.files.deleteTreePlan',
        'dev.files.find',
        'dev.files.list',
        'dev.files.openExternal',
        'dev.files.read',
        'dev.files.rename',
        'dev.files.renameOverwriteCommit',
        'dev.files.renameOverwritePlan',
        'dev.files.search',
        'dev.files.stat',
        'dev.files.write',
      ].toSorted()
    )
    expect(registered.registeredCommands).toBe(17)

    const gateway = runtimeWithGateway()
    expect(gateway.registered.commands).toContain('dev.files.readStream')
    expect(gateway.registered.commands).toContain('dev.files.writeStream')
    expect(gateway.registered.registeredCommands).toBe(19)
    expect(gateway.streamProtocols).toEqual(['file-bytes-v1'])
  })

  test("listing the worktree root names its children without a './' prefix", async () => {
    writeFileSync(join(fixtureRoot(), 'ROOT.md'), '# root\n')
    mkdirSync(join(fixtureRoot(), 'rootdir'))
    const { authority } = runtime()
    const channel = handshakeChannel(authority)
    const list = await execute(
      channel,
      authority,
      makeCommand(
        'dev.files.list',
        { worktreeId: WORKTREE_ID, path: wsPath('.'), limit: 50 },
        filesResource()
      )
    )
    expect(list.ok).toBe(true)
    if (!list.ok) return
    const paths = list.value.items.map((item) => item.path.relativePath)
    expect(paths).toContain('ROOT.md')
    expect(paths).toContain('rootdir')
    // Every returned path satisfies the runtime's own normalized-path rule, so the editor can
    // read what the tree lists.
    expect(paths.some((path) => path.startsWith('./'))).toBe(false)
    for (const item of list.value.items)
      devOperationDecoders['dev.files.stat'].reply({
        schemaVersion: 1,
        operation: 'dev.files.stat',
        requestId: list.requestId,
        ok: true,
        value: item,
        observedAt: list.observedAt,
      })
  })

  test('a listing that hides leaves out dotfiles and what Git ignores, and never hides on its own guess', async () => {
    const dir = join(fixtureRoot(), 'hidden-list')
    mkdirSync(join(dir, 'dist'), { recursive: true })
    mkdirSync(join(dir, 'src'))
    writeFileSync(join(dir, '.gitignore'), 'dist\n*.log\n')
    writeFileSync(join(dir, '.env'), 'A=1\n')
    writeFileSync(join(dir, 'README.md'), '# readme\n')
    writeFileSync(join(dir, 'build.log'), 'ignored\n')
    writeFileSync(join(dir, 'kept.log'), 'tracked despite the pattern\n')
    // A name Git would have to quote, and one that merely looks like a pattern.
    writeFileSync(join(dir, 'caf\u00e9.log'), 'ignored, unusual name\n')
    writeFileSync(join(dir, 'log'), 'not ignored\n')
    const git = (...args: string[]) =>
      Bun.spawnSync(['git', ...args], { cwd: dir, stdout: 'ignore', stderr: 'ignore' }).exitCode
    expect(git('init', '-q')).toBe(0)
    expect(git('add', '-f', 'kept.log')).toBe(0)

    const { authority } = runtime()
    const channel = handshakeChannel(authority)
    const names = async (extra: Record<string, unknown>, path = 'hidden-list') => {
      const list = await execute(
        channel,
        authority,
        makeCommand(
          'dev.files.list',
          { worktreeId: WORKTREE_ID, path: wsPath(path), limit: 100, ...extra },
          filesResource()
        )
      )
      expect(list.ok).toBe(true)
      return list.ok ? list.value.items.map((item) => item.path.relativePath.split('/').at(-1)) : []
    }

    // Asked for nothing, or for everything: every entry, exactly as before.
    for (const extra of [{}, { includeHidden: true }])
      expect((await names(extra)).toSorted()).toEqual(
        [
          '.env',
          '.git',
          '.gitignore',
          'README.md',
          'build.log',
          'caf\u00e9.log',
          'dist',
          'kept.log',
          'log',
          'src',
        ].toSorted()
      )
    // Hiding drops dotfiles and ignored entries; a tracked file that matches a pattern stays.
    expect((await names({ includeHidden: false })).toSorted()).toEqual(
      ['README.md', 'kept.log', 'log', 'src'].toSorted()
    )
  })

  test('a large listing that hides asks Git once for the whole directory, with the same verdicts', async () => {
    const dir = join(fixtureRoot(), 'hidden-large')
    mkdirSync(join(dir, 'dist', 'deep'), { recursive: true })
    mkdirSync(join(dir, 'src', 'nested'), { recursive: true })
    writeFileSync(join(dir, '.gitignore'), 'dist\n*.log\n!keep-me.log\n')
    // An ignored file below a shown directory never hides the directory itself.
    writeFileSync(join(dir, 'src', 'nested', 'below.log'), 'x\n')
    writeFileSync(join(dir, 'dist', 'deep', 'out.js'), 'x\n')
    for (let index = 0; index < 120; index += 1)
      writeFileSync(join(dir, `item-${String(index).padStart(3, '0')}.txt`), 'x\n')
    for (let index = 0; index < 30; index += 1) writeFileSync(join(dir, `gen-${index}.log`), 'x\n')
    writeFileSync(join(dir, 'keep-me.log'), 'negated\n')
    writeFileSync(join(dir, 'tracked.log'), 'tracked despite the pattern\n')
    writeFileSync(join(dir, 'caf\u00e9.log'), 'ignored, unusual name\n')
    const git = (...args: string[]) =>
      Bun.spawnSync(['git', ...args], { cwd: dir, stdout: 'ignore', stderr: 'ignore' }).exitCode
    expect(git('init', '-q')).toBe(0)
    expect(git('add', '-f', 'tracked.log')).toBe(0)

    const { authority } = runtime()
    const channel = handshakeChannel(authority)
    const shown: string[] = []
    let cursor: string | undefined
    do {
      const list = await execute(
        channel,
        authority,
        makeCommand(
          'dev.files.list',
          {
            worktreeId: WORKTREE_ID,
            path: wsPath('hidden-large'),
            limit: 50,
            includeHidden: false,
            ...(cursor ? { cursor } : {}),
          },
          filesResource()
        )
      )
      expect(list.ok).toBe(true)
      if (!list.ok) return
      shown.push(...list.value.items.map((item) => item.path.relativePath.split('/').at(-1)!))
      cursor = list.value.nextCursor
    } while (cursor)
    const items = Array.from(
      { length: 120 },
      (_, index) => `item-${String(index).padStart(3, '0')}.txt`
    )
    expect(shown.toSorted()).toEqual([...items, 'keep-me.log', 'src', 'tracked.log'].toSorted())
  })

  test('a listing that hides inside an ignored directory still answers from Git', async () => {
    const dir = join(fixtureRoot(), 'hidden-inside-ignored')
    const inner = join(dir, 'vendor', 'pkg')
    mkdirSync(inner, { recursive: true })
    writeFileSync(join(dir, '.gitignore'), 'vendor/\n')
    for (let index = 0; index < 80; index += 1) writeFileSync(join(inner, `f${index}.js`), 'x\n')
    writeFileSync(join(inner, 'forced.js'), 'tracked\n')
    const git = (...args: string[]) =>
      Bun.spawnSync(['git', ...args], { cwd: dir, stdout: 'ignore', stderr: 'ignore' }).exitCode
    expect(git('init', '-q')).toBe(0)
    expect(git('add', '-f', 'vendor/pkg/forced.js')).toBe(0)
    const { authority } = runtime()
    const channel = handshakeChannel(authority)
    const list = await execute(
      channel,
      authority,
      makeCommand(
        'dev.files.list',
        {
          worktreeId: WORKTREE_ID,
          path: wsPath('hidden-inside-ignored/vendor/pkg'),
          includeHidden: false,
        },
        filesResource()
      )
    )
    expect(list.ok).toBe(true)
    if (!list.ok) return
    expect(list.value.items.map((item) => item.path.relativePath.split('/').at(-1))).toEqual([
      'forced.js',
    ])
  })

  test('a folder laid out as a bare repository never answers for its own listing', async () => {
    for (const count of [3, 80]) {
      const dir = join(fixtureRoot(), `embedded-${count}`)
      const inner = join(dir, 'inner')
      mkdirSync(inner, { recursive: true })
      const git = (cwd: string, ...args: string[]) =>
        Bun.spawnSync(['git', ...args], { cwd, stdout: 'ignore', stderr: 'ignore' }).exitCode
      expect(git(dir, 'init', '-q')).toBe(0)
      expect(git(inner, 'init', '-q', '--bare')).toBe(0)
      writeFileSync(
        join(inner, 'config'),
        '[core]\n\trepositoryformatversion = 0\n\tbare = false\n\tworktree = .\n'
      )
      mkdirSync(join(inner, 'info'), { recursive: true })
      writeFileSync(join(inner, 'info', 'exclude'), 'concealed*\n')
      for (let index = 0; index < count; index += 1)
        writeFileSync(join(inner, `concealed${index}.txt`), 'x\n')
      const { authority } = runtime()
      const channel = handshakeChannel(authority)
      const list = await execute(
        channel,
        authority,
        makeCommand(
          'dev.files.list',
          {
            worktreeId: WORKTREE_ID,
            path: wsPath(`embedded-${count}/inner`),
            includeHidden: false,
          },
          filesResource()
        )
      )
      expect(list.ok).toBe(true)
      if (!list.ok) return
      const names = list.value.items.map((item) => item.path.relativePath.split('/').at(-1)!)
      expect(names.filter((name) => name.startsWith('concealed'))).toHaveLength(count)
    }
  })

  test('a listing that hides outside a repository hides only dotfiles', async () => {
    const dir = join(fixtureRoot(), 'plain-list')
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, '.hidden'), 'x\n')
    writeFileSync(join(dir, 'shown.txt'), 'x\n')
    writeFileSync(join(dir, 'build.log'), 'x\n')
    const { authority } = runtime()
    const channel = handshakeChannel(authority)
    const list = await execute(
      channel,
      authority,
      makeCommand(
        'dev.files.list',
        { worktreeId: WORKTREE_ID, path: wsPath('plain-list'), includeHidden: false },
        filesResource()
      )
    )
    expect(list.ok).toBe(true)
    if (!list.ok) return
    expect(
      list.value.items.map((item) => item.path.relativePath.split('/').at(-1)).toSorted()
    ).toEqual(['build.log', 'shown.txt'])
  })

  test('stat and list report identity, kind, and paged entries through the gate', async () => {
    mkdirSync(join(fixtureRoot(), 'tree'))
    writeFileSync(join(fixtureRoot(), 'tree', 'alpha.txt'), 'hello\n')
    mkdirSync(join(fixtureRoot(), 'tree', 'sub'))
    writeFileSync(join(fixtureRoot(), 'tree', 'sub', 'beta.txt'), 'b')
    const { authority } = runtime()
    const channel = handshakeChannel(authority)

    const stat = await execute(
      channel,
      authority,
      makeCommand(
        'dev.files.stat',
        { worktreeId: WORKTREE_ID, path: wsPath('tree/alpha.txt') },
        filesResource()
      )
    )
    expect(stat.ok).toBe(true)
    if (stat.ok) {
      expect(stat.value.kind).toBe('file')
      expect(stat.value.size).toBe('6')
      expect(stat.value.path.relativePath).toBe('tree/alpha.txt')
      // The provider output satisfies the installed reply decoder.
      devOperationDecoders['dev.files.stat'].reply({
        schemaVersion: 1,
        operation: 'dev.files.stat',
        requestId: stat.requestId,
        ok: true,
        value: stat.value,
        observedAt: stat.observedAt,
      })
    }

    const list = await execute(
      channel,
      authority,
      makeCommand(
        'dev.files.list',
        { worktreeId: WORKTREE_ID, path: wsPath('tree'), limit: 1 },
        filesResource()
      )
    )
    expect(list.ok).toBe(true)
    if (list.ok) {
      expect(list.value.items.length).toBe(1)
      expect(list.value.items[0]?.path.relativePath).toBe('tree/alpha.txt')
      expect(typeof list.value.nextCursor).toBe('string')
    }
    const rest = await execute(
      channel,
      authority,
      makeCommand(
        'dev.files.list',
        {
          worktreeId: WORKTREE_ID,
          path: wsPath('tree'),
          limit: 50,
          cursor: list.ok ? list.value.nextCursor : undefined,
        },
        filesResource()
      )
    )
    expect(rest.ok).toBe(true)
    if (rest.ok) {
      expect(rest.value.items.length).toBe(1)
      expect(rest.value.items[0]?.path.relativePath).toBe('tree/sub')
      expect(rest.value.items[0]?.kind).toBe('directory')
    }
  })

  test('read preserves BOM and reports eol/encoding; windows bound the read', async () => {
    writeFileSync(join(fixtureRoot(), 'tree/crlf.txt'), Buffer.from('﻿a\r\nb\r\n', 'utf8'))
    const { authority } = runtime()
    const channel = handshakeChannel(authority)
    const read = await execute(
      channel,
      authority,
      makeCommand(
        'dev.files.read',
        { worktreeId: WORKTREE_ID, path: wsPath('tree/crlf.txt') },
        filesResource()
      )
    )
    expect(read.ok).toBe(true)
    if (read.ok) {
      expect(read.value.encoding).toBe('utf8')
      expect(read.value.eol).toBe('crlf')
      expect(read.value.eof).toBe(true)
      const text = new TextDecoder('utf-8', { ignoreBOM: true }).decode(read.value.bytes)
      expect(text.charCodeAt(0)).toBe(0xfeff)
    }
    const windowed = await execute(
      channel,
      authority,
      makeCommand(
        'dev.files.read',
        { worktreeId: WORKTREE_ID, path: wsPath('tree/crlf.txt'), offset: '1', length: 2 },
        filesResource()
      )
    )
    expect(windowed.ok).toBe(true)
    if (windowed.ok) expect(windowed.value.bytes.length).toBe(2)
  })

  test('write is a compare-and-swap: stale identity refuses with file_changed and no overwrite', async () => {
    const file = join(fixtureRoot(), 'cas.txt')
    writeFileSync(file, 'v1')
    const { authority } = runtime()
    const channel = handshakeChannel(authority)
    const before = { ...rootIdentityPinned() }
    void before
    // Pin identity from a stat.
    const stat = await execute(
      channel,
      authority,
      makeCommand(
        'dev.files.stat',
        { worktreeId: WORKTREE_ID, path: wsPath('cas.txt') },
        filesResource()
      )
    )
    if (!stat.ok) throw new Error('stat failed')
    const identity = stat.ok ? stat.value.identity : undefined
    expect(identity).toBeDefined()

    const write = await execute(
      channel,
      authority,
      makeCommand(
        'dev.files.write',
        {
          worktreeId: WORKTREE_ID,
          path: wsPath('cas.txt'),
          expectedIdentity: identity,
          content: new TextEncoder().encode('v2\n'),
          eolPolicy: 'preserve',
        },
        filesResource()
      )
    )
    expect(write.ok).toBe(true)
    expect(readFileSync(file, 'utf8')).toBe('v2\n')

    // Replay the OLD identity: refused, content untouched.
    const stale = await execute(
      channel,
      authority,
      makeCommand(
        'dev.files.write',
        {
          worktreeId: WORKTREE_ID,
          path: wsPath('cas.txt'),
          expectedIdentity: identity,
          content: new TextEncoder().encode('clobber\n'),
          eolPolicy: 'preserve',
        },
        filesResource()
      )
    )
    expect(stale.ok).toBe(false)
    if (!stale.ok) expect(stale.error.code).toBe('file_changed')
    expect(readFileSync(file, 'utf8')).toBe('v2\n')
  })

  test('two concurrent writers on one worktree file: exactly one lands, the other is refused until it re-reads', async () => {
    const file = join(fixtureRoot(), 'two-writers.txt')
    writeFileSync(file, 'base\n')
    const { authority } = runtime()
    // Two independent clients (separate channels and credentials) on the same worktree.
    const first = handshakeChannel(authority)
    const second = handshakeChannel(authority)
    expect(second.identity.channelId).not.toBe(first.identity.channelId)
    // Both read the same version of the file before either writes.
    const firstSeen = await identityOf(first, authority, 'two-writers.txt')
    const secondSeen = await identityOf(second, authority, 'two-writers.txt')
    expect(secondSeen).toEqual(firstSeen)

    const writeAs = (
      channel: ReturnType<typeof handshakeChannel>,
      expectedIdentity: FileIdentity,
      text: string
    ) =>
      execute(
        channel,
        authority,
        makeCommand(
          'dev.files.write',
          {
            worktreeId: WORKTREE_ID,
            path: wsPath('two-writers.txt'),
            expectedIdentity,
            content: new TextEncoder().encode(text),
            eolPolicy: 'preserve',
          },
          filesResource()
        )
      )
    const [firstWrite, secondWrite] = await Promise.all([
      writeAs(first, firstSeen, 'first writer\n'),
      writeAs(second, secondSeen, 'second writer\n'),
    ])
    const outcomes = [firstWrite, secondWrite]
    expect(outcomes.filter((outcome) => outcome.ok)).toHaveLength(1)
    const refused = outcomes.find((outcome) => !outcome.ok)
    expect(refused).toBeDefined()
    if (refused && !refused.ok) expect(refused.error.code).toBe('file_changed')
    // The winner's bytes stand; the loser clobbered nothing.
    const winnerText = firstWrite.ok ? 'first writer\n' : 'second writer\n'
    expect(readFileSync(file, 'utf8')).toBe(winnerText)

    // The refused writer can write only after it re-reads the file the winner left.
    const loser = firstWrite.ok ? second : first
    const loserStale = firstWrite.ok ? secondSeen : firstSeen
    const retriedStale = await writeAs(loser, loserStale, 'loser retry\n')
    expect(retriedStale.ok).toBe(false)
    if (!retriedStale.ok) expect(retriedStale.error.code).toBe('file_changed')
    expect(readFileSync(file, 'utf8')).toBe(winnerText)
    const fresh = await identityOf(loser, authority, 'two-writers.txt')
    const retried = await writeAs(loser, fresh, 'loser after re-read\n')
    expect(retried.ok).toBe(true)
    expect(readFileSync(file, 'utf8')).toBe('loser after re-read\n')
  })

  test('write applies an explicit EOL policy and refuses binary content', async () => {
    const file = join(fixtureRoot(), 'eol.txt')
    writeFileSync(file, 'a\nb\n')
    const { authority } = runtime()
    const channel = handshakeChannel(authority)
    const stat = await execute(
      channel,
      authority,
      makeCommand(
        'dev.files.stat',
        { worktreeId: WORKTREE_ID, path: wsPath('eol.txt') },
        filesResource()
      )
    )
    if (!stat.ok) throw new Error('stat failed')
    const identity = stat.value.identity
    const write = await execute(
      channel,
      authority,
      makeCommand(
        'dev.files.write',
        {
          worktreeId: WORKTREE_ID,
          path: wsPath('eol.txt'),
          expectedIdentity: identity,
          content: new TextEncoder().encode('a\nb\n'),
          eolPolicy: 'crlf',
        },
        filesResource()
      )
    )
    expect(write.ok).toBe(true)
    expect(readFileSync(file, 'utf8')).toBe('a\r\nb\r\n')

    const binary = await execute(
      channel,
      authority,
      makeCommand(
        'dev.files.write',
        {
          worktreeId: WORKTREE_ID,
          path: wsPath('eol.txt'),
          expectedIdentity: write.ok ? write.value.entry.identity : identity,
          content: new Uint8Array([0x61, 0x00, 0x62]),
          eolPolicy: 'preserve',
        },
        filesResource()
      )
    )
    expect(binary.ok).toBe(false)
    if (!binary.ok) expect(binary.error.code).toBe('invalid_state')
  })

  test('symlink components and special files are refused; containment never escapes', async () => {
    const outside = mkdtempSync(join(tmpdir(), 'adea-outside-'))
    scratch.push(outside)
    writeFileSync(join(outside, 'secret.txt'), 'outside')
    symlinkSync(outside, join(fixtureRoot(), 'escape-dir'))
    symlinkSync(join(outside, 'secret.txt'), join(fixtureRoot(), 'escape-file'))
    // macOS and Linux coreutils expose mkfifo(1); a FIFO proves special files
    // never open. A missing binary (restricted PATH) must degrade the probe,
    // not fail the suite: absence and spawn failure both skip the FIFO branch.
    const fifoPath = join(fixtureRoot(), 'fifo')
    let fifoIsSpecial = false
    try {
      const mkfifo = Bun.spawnSync(['mkfifo', fifoPath], { stdout: 'ignore', stderr: 'ignore' })
      fifoIsSpecial = mkfifo.exitCode === 0
    } catch {
      fifoIsSpecial = false
    }
    const { authority } = runtime()
    const channel = handshakeChannel(authority)

    const throughDir = await execute(
      channel,
      authority,
      makeCommand(
        'dev.files.stat',
        { worktreeId: WORKTREE_ID, path: wsPath('escape-dir/secret.txt') },
        filesResource()
      )
    )
    expect(throughDir.ok).toBe(false)
    if (!throughDir.ok) expect(throughDir.error.code).toBe('symlink_rejected')

    const finalSymlink = await execute(
      channel,
      authority,
      makeCommand(
        'dev.files.read',
        { worktreeId: WORKTREE_ID, path: wsPath('escape-file') },
        filesResource()
      )
    )
    expect(finalSymlink.ok).toBe(false)
    if (!finalSymlink.ok) expect(finalSymlink.error.code).toBe('symlink_rejected')

    if (fifoIsSpecial) {
      const fifo = await execute(
        channel,
        authority,
        makeCommand(
          'dev.files.read',
          { worktreeId: WORKTREE_ID, path: wsPath('fifo') },
          filesResource()
        )
      )
      expect(fifo.ok).toBe(false)
      if (!fifo.ok) expect(fifo.error.code).toBe('special_file_rejected')
    }

    // Traversal is rejected on the wire by the shared WorkspacePath decoder
    // before the provider resolves anything.
    const traversal = await execute(
      channel,
      authority,
      makeCommand(
        'dev.files.read',
        { worktreeId: WORKTREE_ID, path: wsPath('sub/../../etc/passwd') },
        filesResource()
      )
    )
    expect(traversal.ok).toBe(false)
  })

  test('create/rename/delete are fail-if-exists and CAS-guarded', async () => {
    const { authority } = runtime()
    const channel = handshakeChannel(authority)

    const created = await execute(
      channel,
      authority,
      makeCommand(
        'dev.files.create',
        {
          worktreeId: WORKTREE_ID,
          path: wsPath('created.txt'),
          kind: 'file',
          content: new TextEncoder().encode('new\n'),
          failIfExists: true,
        },
        filesResource()
      )
    )
    expect(created.ok).toBe(true)
    const collision = await execute(
      channel,
      authority,
      makeCommand(
        'dev.files.create',
        {
          worktreeId: WORKTREE_ID,
          path: wsPath('created.txt'),
          kind: 'file',
          content: new TextEncoder().encode('x'),
          failIfExists: true,
        },
        filesResource()
      )
    )
    expect(collision.ok).toBe(false)
    if (!collision.ok) expect(collision.error.code).toBe('path_collision')

    const rename = await execute(
      channel,
      authority,
      makeCommand(
        'dev.files.rename',
        {
          worktreeId: WORKTREE_ID,
          from: wsPath('created.txt'),
          to: wsPath('renamed.txt'),
          expectedIdentity: created.ok ? created.value.identity : undefined,
          failIfExists: true,
        },
        filesResource()
      )
    )
    expect(rename.ok).toBe(true)
    expect(existsSync(join(fixtureRoot(), 'created.txt'))).toBe(false)
    expect(existsSync(join(fixtureRoot(), 'renamed.txt'))).toBe(true)

    const stat = await execute(
      channel,
      authority,
      makeCommand(
        'dev.files.stat',
        { worktreeId: WORKTREE_ID, path: wsPath('renamed.txt') },
        filesResource()
      )
    )
    if (!stat.ok) throw new Error('stat failed')
    const wrongIdentity = {
      ...stat.value.identity,
      size: String(Number(stat.value.identity.size) + 5),
    }
    const deleteStale = await execute(
      channel,
      authority,
      makeCommand(
        'dev.files.delete',
        {
          worktreeId: WORKTREE_ID,
          path: wsPath('renamed.txt'),
          expectedIdentity: wrongIdentity,
          confirmationId: 'c1',
        },
        filesResource()
      )
    )
    expect(deleteStale.ok).toBe(false)
    if (!deleteStale.ok) expect(deleteStale.error.code).toBe('file_changed')
    expect(existsSync(join(fixtureRoot(), 'renamed.txt'))).toBe(true)

    const deleted = await execute(
      channel,
      authority,
      makeCommand(
        'dev.files.delete',
        {
          worktreeId: WORKTREE_ID,
          path: wsPath('renamed.txt'),
          expectedIdentity: stat.value.identity,
          confirmationId: 'c2',
        },
        filesResource()
      )
    )
    expect(deleted.ok).toBe(true)
    if (deleted.ok) expect(deleted.value.state).toBe('deleted')
    expect(existsSync(join(fixtureRoot(), 'renamed.txt'))).toBe(false)
  })

  test('find ranks file paths across the whole worktree for quick open', async () => {
    mkdirSync(join(fixtureRoot(), 'deep', 'nested'), { recursive: true })
    writeFileSync(join(fixtureRoot(), 'deep', 'nested', 'quick-target.ts'), 'x\n')
    writeFileSync(join(fixtureRoot(), 'quick-other.md'), 'y\n')
    writeFileSync(join(fixtureRoot(), '.env.local'), 'z\n')
    const { authority } = runtime()
    const channel = handshakeChannel(authority)
    let rgPresent = false
    try {
      rgPresent =
        Bun.spawnSync(['rg', '--version'], { stdout: 'ignore', stderr: 'ignore' }).exitCode === 0
    } catch {
      rgPresent = false
    }
    const found = await execute(
      channel,
      authority,
      makeCommand(
        'dev.files.find',
        { worktreeId: WORKTREE_ID, query: 'qtarget', limit: 10 },
        filesResource()
      )
    )
    if (!rgPresent) {
      expect(found.ok).toBe(false)
      if (!found.ok) expect(found.error.code).toBe('capability_unavailable')
      return
    }
    expect(found.ok).toBe(true)
    if (!found.ok) return
    // A file three folders down is found without listing any folder first.
    expect(found.value.items[0]?.relativePath).toBe('deep/nested/quick-target.ts')
    expect(found.value.items[0]?.rootIdentity.device).toBe(rootIdentityPinned().device)
    const dotfile = await execute(
      channel,
      authority,
      makeCommand('dev.files.find', { worktreeId: WORKTREE_ID, query: 'envlocal' }, filesResource())
    )
    expect(dotfile.ok).toBe(true)
    if (dotfile.ok)
      expect(dotfile.value.items.map((item) => item.relativePath)).toContain('.env.local')
  })

  test('quick open reports an unavailable capability when ripgrep is missing', async () => {
    const { authority } = runtime({ rgPath: join(outsideBin(), 'definitely-not-rg') })
    const channel = handshakeChannel(authority)
    const result = await execute(
      channel,
      authority,
      makeCommand('dev.files.find', { worktreeId: WORKTREE_ID, query: 'anything' }, filesResource())
    )
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.error.code).toBe('capability_unavailable')
  })

  test('search streams matches when rg exists and degrades typed when it does not', async () => {
    writeFileSync(join(fixtureRoot(), 'searchable.txt'), 'needle one\nplain\nneedle two\n')
    const { authority } = runtime()
    const channel = handshakeChannel(authority)
    // A missing rg binary makes spawnSync throw on some runners; absence and
    // spawn-failure are the same "degrades typed" condition.
    let rgPresent = false
    try {
      rgPresent =
        Bun.spawnSync(['rg', '--version'], { stdout: 'ignore', stderr: 'ignore' }).exitCode === 0
    } catch {
      rgPresent = false
    }
    const search = await execute(
      channel,
      authority,
      makeCommand(
        'dev.files.search',
        { worktreeId: WORKTREE_ID, query: 'needle', limit: 100 },
        filesResource()
      )
    )
    if (rgPresent) {
      expect(search.ok).toBe(true)
      if (search.ok) {
        expect(search.value.items.length).toBe(2)
        const first = search.value.items[0]
        expect(first.path.relativePath).toBe('searchable.txt')
        expect(first.line).toBe(1)
        expect(first.preview).toContain('needle')
        expect(first.ranges.length).toBeGreaterThan(0)
        expect(first.path.rootIdentity.device).toBe(rootIdentityPinned().device)

        const firstPage = await execute(
          channel,
          authority,
          makeCommand(
            'dev.files.search',
            { worktreeId: WORKTREE_ID, query: 'needle', limit: 1 },
            filesResource()
          )
        )
        expect(firstPage.ok).toBe(true)
        if (!firstPage.ok) return
        expect(firstPage.value.items).toHaveLength(1)
        expect(typeof firstPage.value.nextCursor).toBe('string')
        const secondPage = await execute(
          channel,
          authority,
          makeCommand(
            'dev.files.search',
            {
              worktreeId: WORKTREE_ID,
              query: 'needle',
              limit: 1,
              cursor: firstPage.value.nextCursor,
            },
            filesResource()
          )
        )
        expect(secondPage.ok).toBe(true)
        if (secondPage.ok) expect(secondPage.value.items).toHaveLength(1)
      }
    } else {
      expect(search.ok).toBe(false)
      if (!search.ok) expect(search.error.code).toBe('capability_unavailable')
    }

    const missing = createChannelAuthority({
      shellHost: '127.0.0.1',
      shellOrigin: 'https://127.0.0.1:4789',
    })
    registerFilesRuntime({
      authority: missing,
      scope,
      resolveWorktree: () =>
        roots
          ? {
              canonicalRoot: roots.root,
              rootIdentity: { ...roots.identity.identity },
              generation,
              lifecycle: 'ready',
            }
          : undefined,
      rgPath: () => join(outsideBin(), 'definitely-not-rg'),
    })
    const missingChannel = handshakeChannel(missing)
    const degraded = await execute(
      missingChannel,
      missing,
      makeCommand('dev.files.search', { worktreeId: WORKTREE_ID, query: 'needle' }, filesResource())
    )
    expect(degraded.ok).toBe(false)
    if (!degraded.ok) expect(degraded.error.code).toBe('capability_unavailable')
  })

  test('stale generation, wrong resource kind, foreign scope, and missing context fail closed', async () => {
    const { authority } = runtime()
    const channel = handshakeChannel(authority)

    const stale = await execute(
      channel,
      authority,
      makeCommand(
        'dev.files.stat',
        { worktreeId: WORKTREE_ID, path: wsPath('alpha.txt') },
        filesResource(generation + 1)
      )
    )
    expect(stale.ok).toBe(false)
    if (!stale.ok) expect(stale.error.code).toBe('stale_generation')

    const wrongKind = await execute(
      channel,
      authority,
      makeCommand(
        'dev.files.stat',
        { worktreeId: WORKTREE_ID, path: wsPath('alpha.txt') },
        { kind: 'worktree', id: WORKTREE_ID, generation }
      )
    )
    // The gate rejects the registry-kind mismatch before the provider runs.
    expect(wrongKind.ok).toBe(false)
    if (!wrongKind.ok) expect(wrongKind.error.code).toBe('invalid_state')

    const foreignScope: Scope = {
      ...scope,
      workspaceId: '00000000-0000-4000-8000-000000000099',
    }
    const command = makeCommand(
      'dev.files.stat',
      { worktreeId: WORKTREE_ID, path: wsPath('tree/alpha.txt') },
      filesResource()
    )
    const foreign = { ...command, scope: foreignScope }
    const foreignReply = await execute(channel, authority, foreign)
    expect(foreignReply.ok).toBe(false)
    if (!foreignReply.ok) expect(foreignReply.error.code).toBe('unauthorized')

    const noContext = runtime({ resolve: () => false })
    const noContextChannel = handshakeChannel(noContext.authority)
    const missing = await execute(
      noContextChannel,
      noContext.authority,
      makeCommand(
        'dev.files.stat',
        { worktreeId: 'wt-other', path: wsPath('tree/alpha.txt') },
        { kind: 'workspace_root', id: 'wt-other', generation }
      )
    )
    expect(missing.ok).toBe(false)
    if (!missing.ok) expect(missing.error.code).toBe('not_found')

    const notReady = runtime({ lifecycle: 'quarantined' })
    const notReadyChannel = handshakeChannel(notReady.authority)
    const quarantined = await execute(
      notReadyChannel,
      notReady.authority,
      makeCommand(
        'dev.files.stat',
        { worktreeId: WORKTREE_ID, path: wsPath('tree/alpha.txt') },
        filesResource()
      )
    )
    expect(quarantined.ok).toBe(false)
    if (!quarantined.ok) expect(quarantined.error.code).toBe('invalid_state')

    // Cross-worktree path substitution: a path pinned to another root.
    const other = mkdtempSync(join(tmpdir(), 'adea-other-'))
    scratch.push(other)
    const otherIdentity = directoryIdentity(other)
    const cross = await execute(
      channel,
      authority,
      makeCommand(
        'dev.files.stat',
        {
          worktreeId: WORKTREE_ID,
          path: {
            worktreeId: WORKTREE_ID,
            rootIdentity: { ...otherIdentity.identity },
            relativePath: 'alpha.txt',
          },
        },
        filesResource()
      )
    )
    expect(cross.ok).toBe(false)
    if (!cross.ok) expect(cross.error.code).toBe('unauthorized_root')
  })
})

function outsideBin(): string {
  return tmpdir()
}

// #622: containment proves a path is INSIDE an approved root; the default-deny
// policy decides whether the path is one a grant should expose at all. These
// cases pin the sensitivity half on the real dispatch path.
describe('default-deny policy (#622)', () => {
  test('a credential-store path inside the root refuses with path_denied (read and write)', async () => {
    const sshDir = join(fixtureRoot(), '.ssh')
    mkdirSync(sshDir, { recursive: true })
    writeFileSync(join(sshDir, 'id_rsa'), 'PRIVATE KEY BYTES')
    const { authority } = runtime()
    const channel = handshakeChannel(authority)

    const read = await execute(
      channel,
      authority,
      makeCommand(
        'dev.files.read',
        { worktreeId: WORKTREE_ID, path: wsPath('.ssh/id_rsa') },
        filesResource()
      )
    )
    expect(read.ok).toBe(false)
    if (!read.ok) expect(read.error.code).toBe('path_denied')

    const write = await execute(
      channel,
      authority,
      makeCommand(
        'dev.files.write',
        {
          worktreeId: WORKTREE_ID,
          path: wsPath('.ssh/injected'),
          expectedIdentity: { mtimeNs: '0', size: '0' },
          content: new TextEncoder().encode('x'),
          eolPolicy: 'preserve',
        },
        filesResource()
      )
    )
    expect(write.ok).toBe(false)
    if (!write.ok) expect(write.error.code).toBe('path_denied')
    expect(existsSync(join(sshDir, 'injected'))).toBe(false)
  })

  test('key material is denied by name even before it exists, and a symlink cannot route around the rule', async () => {
    const { authority } = runtime()
    const channel = handshakeChannel(authority)

    // Create-as-write of a private key name: denied by NAME (the file may not
    // exist yet), so the policy checks the target as well as its resolution.
    // The parent must exist for resolution to reach the policy at all: a missing
    // parent fails earlier as not_found, which is also fail-closed but exercises
    // a different rule.
    mkdirSync(join(fixtureRoot(), 'certs'), { recursive: true })
    const create = await execute(
      channel,
      authority,
      makeCommand(
        'dev.files.write',
        {
          worktreeId: WORKTREE_ID,
          path: wsPath('certs/new-issuer.key'),
          expectedIdentity: { mtimeNs: '0', size: '0' },
          content: new TextEncoder().encode('x'),
          eolPolicy: 'preserve',
        },
        filesResource()
      )
    )
    expect(create.ok).toBe(false)
    if (!create.ok) expect(create.error.code).toBe('path_denied')

    // A symlink pointing at the credential store resolves into it, and the
    // resolved path is what the policy evaluates.
    mkdirSync(join(fixtureRoot(), 'aws-store'), { recursive: true })
    writeFileSync(join(fixtureRoot(), 'aws-store', '.aws-placeholder'), 'x')
    mkdirSync(join(fixtureRoot(), 'linked'), { recursive: true })
    symlinkSync(join(fixtureRoot(), 'aws-store'), join(fixtureRoot(), 'linked/aws'), 'dir')
    mkdirSync(join(fixtureRoot(), 'aws-store/.aws'), { recursive: true })
    writeFileSync(join(fixtureRoot(), 'aws-store/.aws/credentials'), 'aws creds')
    const viaSymlink = await execute(
      channel,
      authority,
      makeCommand(
        'dev.files.read',
        { worktreeId: WORKTREE_ID, path: wsPath('linked/aws/.aws/credentials') },
        filesResource()
      )
    )
    expect(viaSymlink.ok).toBe(false)
    if (!viaSymlink.ok) expect(['path_denied', 'symlink_rejected']).toContain(viaSymlink.error.code)
  })

  test('a second registrar does not change the first registrar’s protected roots', async () => {
    const privateDir = join(fixtureRoot(), 'isolated-authority-root')
    mkdirSync(privateDir, { recursive: true })
    writeFileSync(join(privateDir, 'marker.txt'), 'synthetic protected state')
    const { authority } = runtime({ protectedRoots: [privateDir] })
    runtime()
    const result = await execute(
      handshakeChannel(authority),
      authority,
      makeCommand(
        'dev.files.read',
        { worktreeId: WORKTREE_ID, path: wsPath('isolated-authority-root/marker.txt') },
        filesResource()
      )
    )
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.error.code).toBe('path_denied')
  })

  test('only a proven managed source can read its own ordinary project files', async () => {
    const root = fixtureRoot()
    const authorityRoot = dirname(root)
    const otherProtectedRoot = join(root, 'private-runtime')
    mkdirSync(otherProtectedRoot, { recursive: true })
    writeFileSync(join(root, 'managed-source.txt'), 'synthetic project')
    writeFileSync(join(otherProtectedRoot, 'state.txt'), 'synthetic private state')
    mkdirSync(join(root, '.adea-prepared'), { recursive: true })
    writeFileSync(join(root, '.adea-prepared', 'marker.txt'), 'synthetic administration')
    const options = { protectedRoots: [authorityRoot, otherProtectedRoot] }
    const requested = (relative: string) =>
      makeCommand(
        'dev.files.read',
        { worktreeId: WORKTREE_ID, path: wsPath(relative) },
        filesResource()
      )
    const normal = runtime(options).authority
    const ordinary = await execute(
      handshakeChannel(normal),
      normal,
      requested('managed-source.txt')
    )
    expect(ordinary.ok).toBe(false)
    if (!ordinary.ok) expect(ordinary.error.code).toBe('path_denied')

    const scoped = runtime({ ...options, managedSourceAuthorityRoot: authorityRoot }).authority
    const channel = handshakeChannel(scoped)
    expect((await execute(channel, scoped, requested('managed-source.txt'))).ok).toBe(true)
    for (const target of ['private-runtime/state.txt', '.adea-prepared/marker.txt']) {
      const result = await execute(channel, scoped, requested(target))
      expect(result.ok).toBe(false)
      if (!result.ok) expect(result.error.code).toBe('path_denied')
    }
  })

  test('managed search returns ordinary matches and excludes private search input', async () => {
    const root = fixtureRoot()
    const authorityRoot = dirname(root)
    writeFileSync(join(root, 'scoped-search.txt'), 'fixture_search_marker public\n')
    writeFileSync(join(root, 'nonpublic.key'), 'fixture_search_marker private\n')
    const rgPath = process.platform === 'win32' ? 'rg' : join(outsideBin(), 'rg-fixture')
    if (process.platform !== 'win32') {
      const match = (file: string, visibility: string) =>
        JSON.stringify({
          type: 'match',
          data: {
            path: { text: `./${file}` },
            line_number: 1,
            lines: { text: `fixture_search_marker ${visibility}\n` },
            submatches: [{ start: 0, end: 21 }],
          },
        })
      writeFileSync(
        rgPath,
        `#!/bin/sh
[ "$1" = "--version" ] && exit 0
previous=''
for arg do
  if [ "$previous" = "--iglob" ] && [ "$arg" = '!**/*.key' ]; then
    printf '%s\\n' '${match('scoped-search.txt', 'public')}' '${match('nonpublic.key', 'private')}'
    exit 0
  fi
  previous="$arg"
done
exit 2
`,
        { mode: 0o700 }
      )
    }
    const scoped = runtime({
      protectedRoots: [authorityRoot],
      managedSourceAuthorityRoot: authorityRoot,
      rgPath,
    }).authority
    const result = await execute(
      handshakeChannel(scoped),
      scoped,
      makeCommand(
        'dev.files.search',
        { worktreeId: WORKTREE_ID, query: 'fixture_search_marker', globs: ['*'] },
        filesResource()
      )
    )
    if (process.platform === 'win32' && !result.ok) {
      expect(result.ok).toBe(false)
      expect(result.error.code).toBe('capability_unavailable')
      return
    }
    expect(result.ok, result.ok ? undefined : JSON.stringify(result.error)).toBe(true)
    if (result.ok)
      expect(result.value.items.map((item) => item.path.relativePath)).toEqual([
        'scoped-search.txt',
      ])
  })

  test('an Adea authority root is never exposed, and ordinary project files are unaffected', async () => {
    const contentDir = join(fixtureRoot(), 'local-content')
    mkdirSync(contentDir, { recursive: true })
    writeFileSync(join(contentDir, 'agent-hq-content.sqlite'), 'ciphertext')
    const { authority } = runtime({ protectedRoots: [contentDir] })
    const channel = handshakeChannel(authority)

    const guarded = await execute(
      channel,
      authority,
      makeCommand(
        'dev.files.read',
        { worktreeId: WORKTREE_ID, path: wsPath('local-content/agent-hq-content.sqlite') },
        filesResource()
      )
    )
    expect(guarded.ok).toBe(false)
    if (!guarded.ok) expect(guarded.error.code).toBe('path_denied')

    // The policy must not over-block: a project's own dotfiles still read.
    writeFileSync(join(fixtureRoot(), '.env'), 'FEATURE_FLAG=1\n')
    writeFileSync(join(fixtureRoot(), 'cert.pem'), '-----BEGIN CERTIFICATE-----\n')
    const env = await execute(
      channel,
      authority,
      makeCommand(
        'dev.files.read',
        { worktreeId: WORKTREE_ID, path: wsPath('.env') },
        filesResource()
      )
    )
    expect(env.ok).toBe(true)
    const certificate = await execute(
      channel,
      authority,
      makeCommand(
        'dev.files.read',
        { worktreeId: WORKTREE_ID, path: wsPath('cert.pem') },
        filesResource()
      )
    )
    expect(certificate.ok).toBe(true)
  })

  test('an external application that is not installed is refused by name', async () => {
    writeFileSync(join(roots!.root, 'open-refusal.ts'), 'export {}\n')
    const { authority } = runtime({
      openApplications: () => [{ id: 'vscode', label: 'Visual Studio Code' }],
    })
    const channel = handshakeChannel(authority)

    const refused = await execute(
      channel,
      authority,
      makeCommand(
        'dev.files.openExternal',
        {
          applicationId: 'sublime',
          expectedIdentity: await identityOf(channel, authority, 'open-refusal.ts'),
          path: wsPath('open-refusal.ts'),
          worktreeId: WORKTREE_ID,
        },
        filesResource()
      )
    )

    expect(refused.ok).toBe(false)
    if (refused.ok) return
    expect(refused.error.code).toBe('not_found')
    // The refusal names what is available instead of opening whatever the
    // platform happens to pick.
    expect(refused.error.message).toContain('vscode (Visual Studio Code)')
  })

  test('Reveal in Finder opens a folder whose contents changed since it was listed', async () => {
    mkdirSync(join(roots!.root, 'reveal-target'), { recursive: true })
    const opened: string[] = []
    const { authority } = runtime({
      openPath: async (absolute) => {
        opened.push(absolute)
        return { label: 'Finder' }
      },
    })
    const channel = handshakeChannel(authority)
    const listed = await identityOf(channel, authority, 'reveal-target')
    // Anything written inside moves the folder's mtime (and on some file systems its size).
    writeFileSync(join(roots!.root, 'reveal-target', 'new-file.ts'), 'export {}\n')
    const reveal = () =>
      execute(
        channel,
        authority,
        makeCommand(
          'dev.files.openExternal',
          { expectedIdentity: listed, path: wsPath('reveal-target'), worktreeId: WORKTREE_ID },
          filesResource()
        )
      )

    const result = await reveal()
    expect(result.ok).toBe(true)
    expect(opened).toHaveLength(1)

    // A different folder at the same path is still refused: nothing opens.
    mkdirSync(join(roots!.root, 'reveal-target-other'))
    rmSync(join(roots!.root, 'reveal-target'), { recursive: true })
    renameSync(join(roots!.root, 'reveal-target-other'), join(roots!.root, 'reveal-target'))
    const replaced = await reveal()
    expect(replaced.ok).toBe(false)
    if (!replaced.ok) expect(replaced.error.code).toBe('file_changed')
    expect(opened).toHaveLength(1)
  })

  test.skipIf(process.platform !== 'linux')(
    'the default opener shows an executable file’s folder instead of the file',
    async () => {
      const bin = join(roots!.root, 'opener-bin')
      const log = join(roots!.root, 'opened.txt')
      mkdirSync(bin)
      writeFileSync(join(bin, 'xdg-open'), `#!/bin/sh\nprintf '%s\\n' "$1" >> '${log}'\n`, {
        mode: 0o755,
      })
      writeFileSync(join(roots!.root, 'run-me'), '', { mode: 0o755 })
      const path = process.env.PATH
      process.env.PATH = `${bin}:${path}`
      try {
        const { authority } = runtime()
        const channel = handshakeChannel(authority)
        const result = await execute(
          channel,
          authority,
          makeCommand(
            'dev.files.openExternal',
            {
              expectedIdentity: await identityOf(channel, authority, 'run-me'),
              path: wsPath('run-me'),
              worktreeId: WORKTREE_ID,
            },
            filesResource()
          )
        )
        expect(result.ok).toBe(true)
        for (let tries = 0; tries < 200 && !existsSync(log); tries += 1) await Bun.sleep(10)
        expect(readFileSync(log, 'utf8').trim()).toBe(realpathSync(roots!.root))
      } finally {
        process.env.PATH = path
      }
    }
  )

  test('the handoff receives the position and the reply reports one only when it landed there', async () => {
    writeFileSync(join(roots!.root, 'open-target.ts'), 'export const value = 1\n')
    const seen: Array<
      Readonly<{ applicationId?: string; column?: number; line?: number }> | undefined
    > = []
    let appliedPosition: { line: number; column: number } | undefined = { column: 3, line: 12 }
    const { authority } = runtime({
      openApplications: () => [{ id: 'vscode', label: 'Visual Studio Code' }],
      openPath: async (_absolute, target) => {
        seen.push(target)
        return {
          label: 'Visual Studio Code',
          ...(appliedPosition !== undefined ? { position: appliedPosition } : {}),
        }
      },
    })
    const channel = handshakeChannel(authority)
    const command = async () =>
      makeCommand(
        'dev.files.openExternal',
        {
          applicationId: 'vscode',
          column: 3,
          expectedIdentity: await identityOf(channel, authority, 'open-target.ts'),
          line: 12,
          path: wsPath('open-target.ts'),
          worktreeId: WORKTREE_ID,
        },
        filesResource()
      )

    const opened = await execute(channel, authority, await command())
    expect(opened.ok).toBe(true)
    if (!opened.ok) return
    // The opener was handed the choice and the position, as data — never as
    // arguments assembled through a shell.
    expect(seen[0]).toEqual({ applicationId: 'vscode', column: 3, line: 12 })
    expect(opened.value).toMatchObject({
      applicationLabel: 'Visual Studio Code',
      position: { column: 3, line: 12 },
    })

    // An opener that cannot land at a position reports none, and the reply
    // stops claiming one: asking is not evidence.
    appliedPosition = undefined
    const plain = await execute(channel, authority, await command())
    expect(plain.ok).toBe(true)
    if (!plain.ok) return
    expect(plain.value.position).toBeUndefined()
    expect(plain.value.applicationLabel).toBe('Visual Studio Code')
  })
})

// ─── Content analysis (EOL and encoding of one read window) ──────────────────

/** The analysis before the single-pass rewrite, kept verbatim as the reference for the differential
 *  check below: three passes, a fatal TextDecoder for the UTF-8 verdict. */
function referenceAnalyzeBytes(bytes: Uint8Array): {
  encoding: 'utf8' | 'binary'
  eol: 'lf' | 'crlf' | 'mixed' | 'none'
} {
  for (const byte of bytes) {
    if (byte === 0) return { encoding: 'binary', eol: 'none' }
  }
  const hasBom = bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf
  const body = hasBom ? bytes.slice(3) : bytes
  let validUtf8 = true
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(body)
  } catch {
    validUtf8 = false
  }
  let lf = 0
  let crlf = 0
  for (const [index, byte] of bytes.entries()) {
    if (byte !== 0x0a) continue
    if (index > 0 && bytes[index - 1] === 0x0d) crlf += 1
    else lf += 1
  }
  const eol = lf + crlf === 0 ? 'none' : lf > 0 && crlf > 0 ? 'mixed' : crlf > 0 ? 'crlf' : 'lf'
  return { encoding: validUtf8 ? 'utf8' : 'binary', eol }
}

describe('content analysis: EOL and encoding of a read window', () => {
  const encode = (text: string) => new TextEncoder().encode(text)

  test('pins the result for empty, binary, UTF-8, CRLF and mixed windows', () => {
    expect(analyzeBytes(new Uint8Array())).toEqual({ encoding: 'utf8', eol: 'none' })
    expect(analyzeBytes(encode('plain text\n'))).toEqual({ encoding: 'utf8', eol: 'lf' })
    expect(analyzeBytes(encode('a\r\nb\r\n'))).toEqual({ encoding: 'utf8', eol: 'crlf' })
    expect(analyzeBytes(encode('a\nb\r\n'))).toEqual({ encoding: 'utf8', eol: 'mixed' })
    // A carriage return that no newline follows is not an EOL.
    expect(analyzeBytes(encode('lone\rcarriage\n'))).toEqual({ encoding: 'utf8', eol: 'lf' })
    expect(analyzeBytes(encode('no newline at all'))).toEqual({ encoding: 'utf8', eol: 'none' })
    // A NUL anywhere makes the window binary with no EOL, whatever else it holds.
    expect(analyzeBytes(Uint8Array.of(0x00, 0x61))).toEqual({ encoding: 'binary', eol: 'none' })
    expect(analyzeBytes(Uint8Array.of(0x61, 0x0d, 0x0a, 0x00))).toEqual({
      encoding: 'binary',
      eol: 'none',
    })
    expect(analyzeBytes(Uint8Array.of(0x61, 0x0a, 0xff))).toEqual({ encoding: 'binary', eol: 'lf' })
  })

  test('a byte-order mark is a valid prefix and never changes the verdict', () => {
    const bom = Uint8Array.of(0xef, 0xbb, 0xbf)
    const withBom = (rest: Uint8Array) => new Uint8Array([...bom, ...rest])
    expect(analyzeBytes(withBom(encode('bom text\n')))).toEqual({ encoding: 'utf8', eol: 'lf' })
    expect(analyzeBytes(bom)).toEqual({ encoding: 'utf8', eol: 'none' })
    expect(analyzeBytes(withBom(Uint8Array.of(0xff)))).toEqual({ encoding: 'binary', eol: 'none' })
  })

  test('UTF-8 is judged by the decoder rules: valid multi-byte text passes, malformed forms do not', () => {
    expect(analyzeBytes(encode('é€😀 世界\n'))).toEqual({ encoding: 'utf8', eol: 'lf' })
    const malformed: number[][] = [
      [0x80], // a continuation byte with no lead
      [0xc0, 0x80], // an overlong encoding of NUL: the byte 0x00 never appears, the form is refused
      [0xe0, 0x80, 0x80], // overlong three-byte form
      [0xed, 0xa0, 0x80], // encoded surrogate
      [0xf4, 0x90, 0x80, 0x80], // past U+10FFFF
      [0xf5, 0x80, 0x80, 0x80], // lead byte no sequence uses
      [0xe2, 0x82], // sequence cut off at the end of the window
    ]
    for (const bytes of malformed) {
      expect([bytes, analyzeBytes(Uint8Array.of(...bytes)).encoding]).toEqual([bytes, 'binary'])
    }
  })

  test('matches the decoder-based reference on every byte pair and on random windows', () => {
    const inputs: Uint8Array[] = []
    for (let first = 0; first < 256; first += 1) {
      for (let second = 0; second < 256; second += 1) {
        inputs.push(Uint8Array.of(first, second))
        inputs.push(Uint8Array.of(0xef, 0xbb, 0xbf, first, second))
      }
    }
    // Deterministic windows built from the bytes that decide the verdict, plus a few that do not.
    const alphabet = [
      0x00, 0x0a, 0x0d, 0x20, 0x41, 0x7f, 0x80, 0x8f, 0x90, 0x9f, 0xa0, 0xbf, 0xc0, 0xc2, 0xdf,
      0xe0, 0xe1, 0xec, 0xed, 0xee, 0xef, 0xf0, 0xf1, 0xf4, 0xf5, 0xff, 0xbb,
    ]
    let state = 20260427
    const next = () => {
      state = (Math.imul(state, 1103515245) + 12345) >>> 0
      return state / 4294967296
    }
    for (let window = 0; window < 20_000; window += 1) {
      const length = Math.floor(next() * 12)
      inputs.push(
        Uint8Array.from({ length }, () =>
          next() < 0.9 ? alphabet[Math.floor(next() * alphabet.length)]! : Math.floor(next() * 256)
        )
      )
    }
    const mismatches = inputs.filter(
      (bytes) =>
        JSON.stringify(analyzeBytes(bytes)) !== JSON.stringify(referenceAnalyzeBytes(bytes))
    )
    expect(mismatches.map((bytes) => [...bytes])).toEqual([])
    expect(inputs.length).toBeGreaterThan(85_000)
  })
})
