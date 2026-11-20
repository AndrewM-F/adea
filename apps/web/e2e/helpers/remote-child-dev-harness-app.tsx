import { createSignal, Show } from 'solid-js'
import { render } from '@solidjs/web'
import { Button } from '@adea-ai/ui/components/ui/button'
import type { DevRuntimeService } from '@adea-ai/dev-view/platform'
import type { DevCommand, DevReply } from '@adea-ai/types/dev-runtime'
import { RemoteChildDevView } from '../../src/components/remote-child-dev-view'

const scope = {
  accountId: '00000000-0000-4000-8000-000000000001',
  workspaceId: '00000000-0000-4000-8000-000000000002',
  runtimeNodeId: '00000000-0000-4000-8000-000000000003',
}
const selector = {
  intentId: '00000000-0000-4000-8000-000000000004',
  delegationId: 'dlg_01ARZ3NDEKTSV4RRFFQ69G5FAV',
}
let calls = 0
let revoked = false
let deferNext = false
let release: (() => void) | undefined
const runtime = {
  preferenceScope: () => scope,
  state: () => ({ status: 'ready' }),
  execute: async (command: DevCommand) => {
    calls++
    if (Object.keys(command.body).toSorted().join(',') !== 'delegationId,intentId')
      throw new Error('invalid selector')
    if (deferNext) {
      deferNext = false
      await new Promise<void>((resolve) => {
        release = resolve
      })
    }
    if (revoked) throw new Error('access revoked')
    return {
      schemaVersion: 1,
      operation: command.operation,
      requestId: command.requestId,
      ok: true,
      observedAt: '2026-10-28T00:00:00.000Z',
      value: {
        kind: 'control_plane_remote',
        id: 'remote-session',
        scope,
        lifecycle: 'active',
        archived: false,
        projection: 'remote_read_only',
        generation: 1,
        version: 1,
        remote: {
          ...selector,
          childExecutionId: 'exe_01ARZ3NDEKTSV4RRFFQ69G5FAV',
          childAttemptId: 'att_01ARZ3NDEKTSV4RRFFQ69G5FAV',
          runtimeConnectionId: 'rtc_01ARZ3NDEKTSV4RRFFQ69G5FAV',
          nativeSessionId: 'ses_01ARZ3NDEKTSV4RRFFQ69G5FAV',
          ownerInstanceId: '00000000-0000-4000-8000-000000000005',
        },
      },
    } as DevReply
  },
} as unknown as DevRuntimeService
const [open, setOpen] = createSignal(false)
render(
  () => (
    <Show when={open()} fallback={<Button onClick={() => setOpen(true)}>Open child in Dev</Button>}>
      <RemoteChildDevView
        runtime={runtime}
        selection={{ scope, ...selector }}
        onClose={() => setOpen(false)}
      />
    </Show>
  ),
  document.getElementById('app')!
)
Object.assign(window, {
  remoteChildHarness: {
    calls: () => calls,
    defer: () => {
      deferNext = true
    },
    release: () => release?.(),
    revoke: () => {
      revoked = true
    },
  },
})
