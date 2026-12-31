// Search identity reuse: a bounded page may carry thousands of matches in the
// same file, and each unique path's containment proof and identity read must
// happen once per response, not once per match. The fake ripgrep keeps the
// search stream deterministic so ordering, ranges, dropped unsafe paths,
// vanished files, and malformed events can be checked without a real walk.
import { createHmac, randomBytes } from 'node:crypto'
import * as fs from 'node:fs'
import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, spyOn, test } from 'bun:test'

import {
  devCommandProofMessage,
  devOperationDefinitions,
  type DevCommand,
  type DevOperation,
  type FileIdentity,
  type Scope,
} from '../../../packages/types/src/dev-runtime'

import { createChannelAuthority } from '../shell/src/dev-runtime/channel/authority'
import { registerFilesRuntime } from '../shell/src/dev-runtime/files/register'
import { directoryIdentity } from '../shell/src/dev-runtime/worktrees/identity'

const scope: Scope = {
  accountId: '00000000-0000-4000-8000-000000000001',
  workspaceId: '00000000-0000-4000-8000-000000000002',
  runtimeNodeId: '00000000-0000-4000-8000-000000000003',
}
const WORKTREE_ID = 'wt-files-search-reuse-01'
const generation = 5
const scratch: string[] = []

afterEach(() => {
  for (const dir of scratch.splice(0)) rmSync(dir, { recursive: true, force: true })
})

type MatchInput = {
  path: string
  line: number
  text: string
  ranges: readonly Readonly<{ start: number; end: number }>[]
}

function matchEvent({ path, line, text, ranges }: MatchInput): string {
  return JSON.stringify({
    type: 'match',
    data: {
      path: { text: `./${path}` },
      line_number: line,
      lines: { text },
      submatches: ranges.map(({ start, end }) => ({ start, end })),
    },
  })
}

function byteRanges(text: string, needle: string): { start: number; end: number }[] {
  const ranges: { start: number; end: number }[] = []
  let at = text.indexOf(needle)
  while (at !== -1) {
    const start = Buffer.byteLength(text.slice(0, at), 'utf8')
    ranges.push({ start, end: start + Buffer.byteLength(needle, 'utf8') })
    at = text.indexOf(needle, at + needle.length)
  }
  return ranges
}

function chunksOf(raw: Uint8Array, size: number): Uint8Array[] {
  const chunks: Uint8Array[] = []
  for (let index = 0; index < raw.byteLength; index += size)
    chunks.push(raw.slice(index, index + size))
  return chunks
}

function emptyStream(): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      controller.close()
    },
  })
}

function fakeProcess(chunks: readonly Uint8Array[]) {
  let index = 0
  const stdout = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (index >= chunks.length) controller.close()
      else controller.enqueue(chunks[index++] as Uint8Array)
    },
  })
  return {
    stdout,
    stderr: emptyStream(),
    exited: Promise.resolve(0),
    kill() {},
  }
}

function fixtureRoot(existing: string[] = []): string {
  const base = mkdtempSync(join(tmpdir(), 'adea-files-search-reuse-'))
  scratch.push(base)
  const root = join(realpathSync(base), 'worktree')
  mkdirSync(root, { recursive: true })
  for (const relative of existing) {
    const absolute = join(root, relative)
    mkdirSync(join(absolute, '..'), { recursive: true })
    writeFileSync(absolute, 'fixture\n')
  }
  return root
}

function harness(root: string, rgPath: string) {
  const authority = createChannelAuthority({
    shellHost: '127.0.0.1',
    shellOrigin: 'https://127.0.0.1:4789',
  })
  const identity = directoryIdentity(root)
  registerFilesRuntime({
    authority,
    scope,
    now: () => 1_700_000_000_000,
    resolveWorktree: (worktreeId) =>
      worktreeId === WORKTREE_ID
        ? {
            canonicalRoot: root,
            rootIdentity: { ...identity.identity },
            generation,
            lifecycle: 'ready',
          }
        : undefined,
    rgPath: () => rgPath,
  })
  const at = Date.now()
  const handshake = authority.handshake(
    {
      schemaVersion: 1,
      method: 'dev.runtime.handshake.v1',
      requestId: '00000000-0000-4000-8000-000000000010',
      bootstrap: authority.issueLaunchBootstrap(),
      supportedProtocolVersions: ['1'],
      nonce: randomBytes(32).toString('base64url'),
      issuedAt: new Date(at - 1000).toISOString(),
      expiresAt: new Date(at + 30_000).toISOString(),
    },
    { trusted: true }
  )
  if (!handshake.ok) throw new Error('handshake failed')
  const channel = {
    identity: {
      channelId: handshake.channelId,
      clientCredentialId: handshake.clientCredentialId,
    },
    secret: Buffer.from(handshake.clientSecret, 'base64url'),
  }
  async function execute(operation: DevOperation, body: Record<string, unknown>) {
    const definition = devOperationDefinitions[operation]
    const command: DevCommand = {
      schemaVersion: 1,
      operation,
      requestId: '00000000-0000-4000-8000-000000000011',
      nonce: randomBytes(16).toString('base64url'),
      issuedAt: new Date(at).toISOString(),
      expiresAt: new Date(at + 30_000).toISOString(),
      scope,
      capabilities: [...definition.capabilities].toSorted(),
      resource: { kind: 'workspace_root', id: WORKTREE_ID, generation },
      body,
    }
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
  return { execute }
}

function mockRipgrep(chunksFor: () => Uint8Array[]) {
  const searchArgs: string[][] = []
  const spawn = spyOn(Bun, 'spawn').mockImplementation(((argv: string[], _options?: unknown) => {
    if (argv.includes('--version')) return fakeProcess([])
    searchArgs.push(argv)
    return fakeProcess(chunksFor())
  }) as unknown as typeof Bun.spawn)
  return { spawn, searchArgs }
}

async function search(
  execute: ReturnType<typeof harness>['execute'],
  body: Record<string, unknown>
) {
  const reply = await execute('dev.files.search', {
    worktreeId: WORKTREE_ID,
    query: 'needle',
    ...body,
  })
  if (!reply.ok) throw new Error(`search failed: ${JSON.stringify(reply.error)}`)
  return reply.value as {
    items: Array<{
      path: { relativePath: string }
      identity: FileIdentity
      line: number
      column: number
      preview: string
      ranges: Array<{ start: number; end: number }>
    }>
    partial?: string
  }
}

describe('search file proof reuse', () => {
  test('resolves, guards and stats each matching file once for a page of many matches', async () => {
    const files = 40
    const perFile = 25
    const root = fixtureRoot()
    const lines: string[] = []
    const expected: Array<{ path: string; line: number }> = []
    for (let file = 0; file < files; file += 1) {
      const dir = `pkg-${String(Math.floor(file / 5)).padStart(2, '0')}`
      const path = `${dir}/file-${String(file).padStart(2, '0')}.ts`
      const absolute = join(root, path)
      mkdirSync(join(absolute, '..'), { recursive: true })
      const contents: string[] = []
      for (let line = 1; line <= perFile; line += 1) {
        const text = `export const value${line} = 'needle ${file}-${line}'\n`
        contents.push(text)
        lines.push(
          matchEvent({
            path,
            line,
            text,
            ranges: byteRanges(text, 'needle'),
          })
        )
        expected.push({ path, line })
      }
      writeFileSync(absolute, contents.join(''))
    }
    const chunks = chunksOf(new TextEncoder().encode(`${lines.join('\n')}\n`), 512)
    const rgPath = '/fake/search-reuse/rg-operation-bound'
    const { spawn, searchArgs } = mockRipgrep(() => chunks)
    const calls: Record<string, number> = {}
    const lstatOriginal = fs.lstatSync
    const realpathOriginal = fs.realpathSync
    const lstatSpy = spyOn(fs, 'lstatSync').mockImplementation(((...args: unknown[]) => {
      calls.lstatSync = (calls.lstatSync ?? 0) + 1
      return lstatOriginal(...(args as Parameters<typeof fs.lstatSync>))
    }) as typeof fs.lstatSync)
    const realpathSpy = spyOn(fs, 'realpathSync').mockImplementation(((...args: unknown[]) => {
      calls.realpathSync = (calls.realpathSync ?? 0) + 1
      return realpathOriginal(...(args as Parameters<typeof fs.realpathSync>))
    }) as typeof fs.realpathSync)
    try {
      const { execute } = harness(root, rgPath)
      // Warm the binary probe; the measured search only spawns the content walk.
      await search(execute, { limit: 10_000 })
      const before = { ...calls }
      const spawnsBefore = searchArgs.length
      const result = await search(execute, { limit: 10_000 })
      const measured = {
        lstatSync: (calls.lstatSync ?? 0) - (before.lstatSync ?? 0),
        realpathSync: (calls.realpathSync ?? 0) - (before.realpathSync ?? 0),
      }
      expect(searchArgs.length - spawnsBefore).toBe(1)
      expect(result.partial).toBeUndefined()
      expect(result.items).toHaveLength(files * perFile)
      expect(
        result.items.map((item) => ({ path: item.path.relativePath, line: item.line }))
      ).toEqual(expected)
      // One root lstat + per unique file: two path segments plus one identity lstat.
      expect(measured.lstatSync).toBeLessThanOrEqual(1 + files * 3)
      // One canonical-root realpath + one containment proof per unique file.
      expect(measured.realpathSync).toBeLessThanOrEqual(2 + files)
      // The old per-match fill made these grow with matches, not files.
      expect(measured.lstatSync).toBeLessThan(files * perFile * 2)
    } finally {
      lstatSpy.mockRestore()
      realpathSpy.mockRestore()
      spawn.mockRestore()
    }
  })

  test('preserves order, identity and ranges while dropping unsafe paths and malformed events', async () => {
    const root = fixtureRoot(['src/utf8.ts', '.ssh/id_rsa'])
    writeFileSync(join(root, 'src/utf8.ts'), 'é日本😀 needle one\r\nsecond needle two\n')
    const outside = join(root, '..', 'outside')
    mkdirSync(outside, { recursive: true })
    writeFileSync(join(outside, 'secret.txt'), 'needle secret\n')
    symlinkSync(outside, join(root, 'link'), 'dir')

    const firstLine = 'é日本😀 needle one\r\n'
    const firstText = 'é日本😀 needle one'
    const secondLine = 'second needle two\n'
    const events = [
      matchEvent({
        path: 'src/utf8.ts',
        line: 1,
        text: firstLine,
        ranges: byteRanges(firstLine, 'needle'),
      }),
      matchEvent({
        path: 'link/secret.txt',
        line: 1,
        text: 'needle secret\n',
        ranges: byteRanges('needle secret\n', 'needle'),
      }),
      'not json at all',
      matchEvent({
        path: 'link/secret.txt',
        line: 2,
        text: 'needle secret\n',
        ranges: byteRanges('needle secret\n', 'needle'),
      }),
      '{"type":"begin","data":{"path":{"text":"./src/utf8.ts"}}}',
      matchEvent({
        path: '../outside.txt',
        line: 1,
        text: 'needle outside\n',
        ranges: byteRanges('needle outside\n', 'needle'),
      }),
      matchEvent({
        path: '.ssh/id_rsa',
        line: 1,
        text: 'needle key\n',
        ranges: byteRanges('needle key\n', 'needle'),
      }),
      matchEvent({
        path: '.ssh/id_rsa',
        line: 2,
        text: 'needle key\n',
        ranges: byteRanges('needle key\n', 'needle'),
      }),
      matchEvent({
        path: 'src/utf8.ts',
        line: 2,
        text: secondLine,
        ranges: byteRanges(secondLine, 'needle'),
      }),
      matchEvent({
        path: 'missing.txt',
        line: 1,
        text: 'needle missing\n',
        ranges: byteRanges('needle missing\n', 'needle'),
      }),
      matchEvent({
        path: 'missing.txt',
        line: 2,
        text: 'needle missing\n',
        ranges: byteRanges('needle missing\n', 'needle'),
      }),
    ]
    const encoded = new TextEncoder().encode(`${events.join('\n')}\n`)
    const rgPath = '/fake/search-reuse/rg-semantics'
    // Tiny chunks split multi-byte UTF-8 and JSON lines across stream reads.
    const { spawn } = mockRipgrep(() => chunksOf(encoded, 5))
    try {
      const { execute } = harness(root, rgPath)
      const result = await search(execute, { limit: 50 })
      expect(result.items.map((item) => `${item.path.relativePath}:${item.line}`)).toEqual([
        'src/utf8.ts:1',
        'src/utf8.ts:2',
        'missing.txt:1',
        'missing.txt:2',
      ])
      const live = lstatSync(join(root, 'src/utf8.ts'), { bigint: true })
      const expectedIdentity = {
        device: String(live.dev),
        inode: String(live.ino),
        birthtimeNs: String(live.birthtimeNs),
        mtimeNs: String(live.mtimeNs),
        size: String(live.size),
      }
      for (const item of result.items.slice(0, 2)) {
        expect(item.identity).toEqual(expectedIdentity)
      }
      for (const item of result.items.slice(2)) {
        expect(item.identity).toEqual({ mtimeNs: '0', size: '0' })
      }
      expect(result.items[0]).toMatchObject({
        column: 7,
        preview: firstText,
        ranges: [{ start: 6, end: 12 }],
      })
      expect(result.items[1]).toMatchObject({
        column: 8,
        preview: 'second needle two',
        ranges: [{ start: 7, end: 13 }],
      })
      expect(result.items[0]!.preview.slice(6, 12)).toBe('needle')
      expect(result.items[1]!.preview.slice(7, 13)).toBe('needle')
    } finally {
      spawn.mockRestore()
    }
  })

  test('bounds large line previews and skips malformed bytes without changing ranges', async () => {
    const root = fixtureRoot(['huge/head.js', 'huge/tail.js'])
    const headLine = `needle${'x'.repeat(200_000)}\n`
    const tailLine = `${'y'.repeat(100_000)}needle${'z'.repeat(100)}\n`
    const headEvent = matchEvent({
      path: 'huge/head.js',
      line: 1,
      text: headLine,
      ranges: [{ start: 0, end: 6 }],
    })
    const tailEvent = matchEvent({
      path: 'huge/tail.js',
      line: 1,
      text: tailLine,
      ranges: [{ start: 100_000, end: 100_006 }],
    })
    const encoder = new TextEncoder()
    const prefix = encoder.encode(`${headEvent}\n`)
    const malformed = Uint8Array.from([0xff, 0xfe, 0x0a])
    const suffix = encoder.encode(`${tailEvent}\n`)
    const all = new Uint8Array(prefix.byteLength + malformed.byteLength + suffix.byteLength)
    all.set(prefix, 0)
    all.set(malformed, prefix.byteLength)
    all.set(suffix, prefix.byteLength + malformed.byteLength)
    const rgPath = '/fake/search-reuse/rg-large-lines'
    const { spawn } = mockRipgrep(() => chunksOf(all, 997))
    try {
      const { execute } = harness(root, rgPath)
      const result = await search(execute, { limit: 10 })
      expect(result.items).toHaveLength(2)
      expect(result.items[0]).toMatchObject({
        path: { relativePath: 'huge/head.js' },
        column: 1,
        preview: `needle${'x'.repeat(1994)}`,
        ranges: [{ start: 0, end: 6 }],
      })
      expect(result.items[1]).toMatchObject({
        path: { relativePath: 'huge/tail.js' },
        column: 100_001,
        preview: 'y'.repeat(2000),
        ranges: [],
      })
    } finally {
      spawn.mockRestore()
    }
  })
})
