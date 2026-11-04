import '../../src/start/globals.css'
import type {
  DevCommand,
  DevReply,
  FileEntry,
  FileIdentity,
  Scope,
} from '@adea-ai/types/dev-runtime'
import { render } from 'solid-js/web'

import { CodeEditor } from '../../../../packages/dev-view/src/editor/code-editor'
import type { DevRuntimeService } from '../../../../packages/dev-view/src/platform'

// The Files editor over an in-memory file: reads, compare-and-swap writes and a way to change the
// file behind the editor's back, so the autosave and conflict flows run through the real editor.
const scope: Scope = {
  accountId: '00000000-0000-4000-8000-000000000001',
  workspaceId: '00000000-0000-4000-8000-000000000002',
  runtimeNodeId: '00000000-0000-4000-8000-000000000003',
}
const worktreeId = '00000000-0000-4000-8000-000000000004'
const generation = 7
const rootIdentity = {
  device: 'fixture-device',
  inode: 'fixture-root-inode',
  mtimeNs: '1700000000000000000',
  size: '4096',
}
const observedAt = '2026-01-02T03:04:05.000Z'
const relativePath = 'notes.txt'

const encoder = new TextEncoder()
const decoder = new TextDecoder()
let serial = 1
let text = `${'a long line that only fits the editor when it wraps '.repeat(12)}\nsecond line\n`
const writes: string[] = []

function identity(): FileIdentity {
  const bytes = encoder.encode(text)
  return {
    device: 'fixture-device',
    inode: '42',
    mtimeNs: String(1_700_000_000_000_000 + serial),
    size: String(bytes.byteLength),
    contentSha256: serial.toString(16).padStart(64, '0'),
  }
}
function entry(): FileEntry {
  return {
    path: { worktreeId, rootIdentity, relativePath },
    identity: identity(),
    kind: 'file',
    size: identity().size,
    observedAt,
  }
}
function ok(command: DevCommand, value: unknown): DevReply {
  return {
    schemaVersion: 1,
    operation: command.operation,
    requestId: command.requestId,
    ok: true,
    value,
    observedAt,
  } as DevReply
}

const runtime: DevRuntimeService = {
  state: () => ({ status: 'ready' }),
  preferenceScope: () => scope,
  execute: async (command) => {
    switch (command.operation) {
      case 'dev.files.read':
        return ok(command, {
          entry: entry(),
          offset: '0',
          bytes: encoder.encode(text),
          eof: true,
          eol: 'lf',
          encoding: 'utf8',
        })
      case 'dev.files.stat':
        return ok(command, { identity: identity() })
      case 'dev.files.write': {
        const body = command.body as { expectedIdentity: FileIdentity; content: Uint8Array }
        if (body.expectedIdentity.mtimeNs !== identity().mtimeNs) {
          return {
            schemaVersion: 1,
            operation: command.operation,
            requestId: command.requestId,
            ok: false,
            error: { code: 'file_changed', message: 'The file changed on disk.' },
            observedAt,
          } as unknown as DevReply
        }
        text = decoder.decode(body.content)
        serial += 1
        writes.push(text)
        return ok(command, { entry: { identity: identity() } })
      }
      default:
        throw new Error(`Unexpected editor operation: ${command.operation}`)
    }
  },
} as DevRuntimeService

Object.assign(window, {
  devEditorHarness: {
    report: () => ({ text, writes: [...writes] }),
    /** Another program writes the file. */
    changeOnDisk(next: string) {
      text = next
      serial += 1
    },
  },
})

const root = document.getElementById('harness-root')
if (!root) throw new Error('Editor harness root is missing')
render(
  () => (
    <div class="h-120 w-160">
      <CodeEditor
        runtime={runtime}
        worktree={{ worktreeId, generation, rootIdentity }}
        relativePath={relativePath}
        identity={identity()}
        onClose={() => undefined}
      />
    </div>
  ),
  root
)
