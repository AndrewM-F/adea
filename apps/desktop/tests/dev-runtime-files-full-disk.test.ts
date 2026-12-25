// Saving a project file while the disk fills up. The system then takes the first part of the bytes
// and says how many, without an error: a save that ignores the count puts a cut-off file in place
// of the person's work and reports it as saved.
import { createHash, createHmac, randomBytes } from 'node:crypto'
import * as fs from 'node:fs'
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test'

import {
  devCommandProofMessage,
  devOperationDefinitions,
  type DevCommand,
  type DevOperation,
  type DevStreamGrant,
  type FileIdentity,
  type Scope,
} from '../../../packages/types/src/dev-runtime'
import { writeFileAtomicSync } from '../shell/src/atomic-file'
import { createChannelAuthority } from '../shell/src/dev-runtime/channel/authority'
import { registerFilesRuntime } from '../shell/src/dev-runtime/files/register'
import { directoryIdentity } from '../shell/src/dev-runtime/worktrees/identity'

const scope: Scope = {
  accountId: '00000000-0000-4000-8000-000000000001',
  workspaceId: '00000000-0000-4000-8000-000000000002',
  runtimeNodeId: '00000000-0000-4000-8000-000000000003',
}
const worktreeId = 'wt-full-disk'
const generation = 1
const before = 'what the person had saved before'
const edited = Buffer.alloc(5000, 'edited ')

type Session = {
  grant: DevStreamGrant
  send: (frame: unknown) => void
  close: () => void
  onFrame?: (frame: unknown) => void
}

let base: string
let root: string
let restore: (() => void) | undefined
beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), 'adea-full-disk-')))
  root = join(base, 'worktree')
  mkdirSync(root)
  writeFileSync(join(root, 'notes.md'), before)
})
afterEach(() => {
  restore?.()
  restore = undefined
  rmSync(base, { recursive: true, force: true })
})

/** A disk that takes at most `piece` bytes a call and has room for `room` bytes in all. */
function disk({ room, piece = room }: { room: number; piece?: number }) {
  const real = fs.writeSync
  let left = room
  const spy = spyOn(fs, 'writeSync').mockImplementation(((
    fd: number,
    data: Uint8Array,
    offset = 0,
    length = data.byteLength - offset
  ) => {
    if (left === 0) throw Object.assign(new Error('ENOSPC: no space left'), { code: 'ENOSPC' })
    const written = real(fd, data, offset, Math.min(length, piece, left))
    left -= written
    return written
  }) as typeof fs.writeSync)
  restore = () => spy.mockRestore()
}

/** The machine's own file commands, called the way the editor's channel calls them. */
function machine() {
  const identity = directoryIdentity(root).identity
  let stream: ((session: Session) => void) | undefined
  const authority = createChannelAuthority({
    shellHost: '127.0.0.1',
    shellOrigin: 'https://127.0.0.1:4789',
  })
  registerFilesRuntime({
    authority,
    scope,
    gateway: {
      registerStreamHandler: (_protocol, provider) => {
        stream = provider as unknown as (session: Session) => void
      },
    },
    resolveWorktree: () => ({
      canonicalRoot: root,
      rootIdentity: { ...identity },
      generation,
      lifecycle: 'ready',
    }),
    rgPath: () => 'rg',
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
  if (!handshake.ok) throw new Error('handshake refused')
  const { channelId, clientCredentialId, clientSecret } = handshake

  const run = async (operation: DevOperation, body: Record<string, unknown>) => {
    const command = {
      schemaVersion: 1,
      operation,
      requestId: '00000000-0000-4000-8000-000000000011',
      nonce: randomBytes(16).toString('base64url'),
      issuedAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 30_000).toISOString(),
      scope,
      capabilities: [...devOperationDefinitions[operation].capabilities].toSorted(),
      resource: { kind: 'workspace_root', id: worktreeId, generation },
      body: {
        worktreeId,
        path: { worktreeId, rootIdentity: { ...identity }, relativePath: 'notes.md' },
        ...body,
      },
    } as DevCommand
    const proof = createHmac('sha256', Buffer.from(clientSecret, 'base64url'))
      .update(devCommandProofMessage({ channelId, clientCredentialId, command }), 'utf8')
      .digest('base64url')
    return authority.execute({ channelId, clientCredentialId, command, proof }, { trusted: true })
  }
  const pinned = async (): Promise<FileIdentity> => {
    const reply = await run('dev.files.stat', {})
    if (!reply.ok) throw new Error('stat refused')
    return (reply.value as { identity: FileIdentity }).identity
  }
  return {
    save: async () =>
      run('dev.files.write', {
        expectedIdentity: await pinned(),
        content: new Uint8Array(edited),
        eolPolicy: 'preserve',
      }),
    /** The way a large file is saved: a grant first, then its bytes. Returns what came back. */
    saveLarge: async () => {
      const reply = await run('dev.files.writeStream', {
        expectedIdentity: await pinned(),
        byteLength: String(edited.byteLength),
        contentSha256: createHash('sha256').update(edited).digest('hex'),
        eolPolicy: 'preserve',
        direction: 'write',
      })
      if (!reply.ok) throw new Error(`no grant: ${JSON.stringify(reply.error)}`)
      const sent: unknown[] = []
      const session: Session = {
        grant: reply.value as DevStreamGrant,
        send: (frame) => sent.push(frame),
        close: () => {},
      }
      stream!(session)
      session.onFrame?.({
        type: 'input',
        sequence: '0',
        generation,
        bytes: new Uint8Array(edited),
      })
      return sent
    },
  }
}

const onDisk = () => readFileSync(join(root, 'notes.md'), 'utf8')

test('a save that runs out of disk is refused and leaves the saved file whole', async () => {
  const { save } = machine()
  disk({ room: 1000 })
  expect((await save()).ok).toBe(false)
  expect(onDisk()).toBe(before)
  expect(readdirSync(root)).toEqual(['notes.md'])
})

test('a large save that runs out of disk is refused and leaves the saved file whole', async () => {
  const { saveLarge } = machine()
  disk({ room: 1000 })
  expect(await saveLarge()).toMatchObject([{ type: 'error' }])
  expect(onDisk()).toBe(before)
  expect(readdirSync(root)).toEqual(['notes.md'])
})

test('a save the system takes in pieces is saved whole', async () => {
  const { save, saveLarge } = machine()
  disk({ room: Infinity, piece: 999 })
  expect((await save()).ok).toBe(true)
  expect(onDisk()).toBe(edited.toString())
  writeFileSync(join(root, 'notes.md'), before)
  expect(await saveLarge()).toEqual([])
  expect(onDisk()).toBe(edited.toString())
})

test('a state file of the app is never replaced by a cut-off one', () => {
  const path = join(root, 'notes.md')
  disk({ room: 1000 })
  expect(() => writeFileAtomicSync(path, edited)).toThrow('ENOSPC')
  expect(onDisk()).toBe(before)
  expect(readdirSync(root)).toEqual(['notes.md'])
})
