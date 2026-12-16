import './harness.css'
import type {
  DevCommand,
  DevReply,
  FileEntry,
  FileIdentity,
  Scope,
} from '@adea-ai/types/dev-runtime'
import { render } from '@solidjs/web'
import { Toaster } from '@adea-ai/ui/components/ui/toast'

import { CodeEditor } from '../../../../packages/dev-view/src/editor/code-editor'
import { setEditorPreferences } from '../../../../packages/dev-view/src/editor/editor-preferences'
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
// `?file=` opens another fixture, for the previews (Markdown, CSV). `?split=1` opens the file in
// two editors, as two panes do; `?git=1` reports its second line as added since the index.
const search = new URLSearchParams(location.search)
const relativePath = search.get('file') ?? 'notes.txt'
const split = search.get('split') === '1'
const git = search.get('git') === '1'
const FIXTURES: Readonly<Record<string, string>> = {
  'README.md': '# Fixture title\n\nSome **bold** words.\n',
  'rows.csv': 'name,count\n"Ada, L.",3\nGrace,5\n',
}

const encoder = new TextEncoder()
const decoder = new TextDecoder()
let serial = 1
let text =
  FIXTURES[relativePath] ??
  `${'a long line that only fits the editor when it wraps '.repeat(12)}\nsecond line\n`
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
      case 'dev.git.diff':
        if (!git) throw new Error('Not a git worktree')
        return ok(command, {
          items: [
            {
              path: { worktreeId, rootIdentity, relativePath },
              oldStart: 2,
              oldLines: 0,
              newStart: 2,
              newLines: 1,
              lines: [{ kind: 'add', text: 'second line' }],
            },
          ],
        })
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
    /** The Settings switch, through the same module instance the editor reads. */
    setWordWrap: (wordWrap: boolean) => setEditorPreferences({ wordWrap }),
  },
})

const root = document.getElementById('harness-root')
if (!root) throw new Error('Editor harness root is missing')
render(
  () => (
    <div class="flex h-120 w-320">
      <div class="h-120 w-160">
        <CodeEditor
          runtime={runtime}
          worktree={{ worktreeId, generation, rootIdentity }}
          relativePath={relativePath}
          identity={identity()}
          onClose={() => undefined}
        />
      </div>
      {split ? (
        <div class="h-120 w-160">
          <CodeEditor
            runtime={runtime}
            worktree={{ worktreeId, generation, rootIdentity }}
            relativePath={relativePath}
            identity={identity()}
            onClose={() => undefined}
          />
        </div>
      ) : null}
      <Toaster position="bottom-right" />
    </div>
  ),
  root
)
