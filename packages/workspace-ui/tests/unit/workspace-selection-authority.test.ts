import { expect, test } from 'bun:test'
import { workspaceStore } from '@adea-ai/state'

import {
  captureWorkspaceSelectionAuthority,
  isWorkspaceSelectionAuthorityCurrent,
} from '../../src/workspace-selection-authority'

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((complete) => {
    resolve = complete
  })
  return { promise, resolve }
}

test('a late selection callback observes principal retirement after its reactive view is disposed', async () => {
  const workspaceId = `identity-fence-${crypto.randomUUID()}`
  const authority = captureWorkspaceSelectionAuthority(workspaceId)
  const result = deferred<string>()
  let selectedChannel: string | undefined
  const lateSelection = result.promise.then((channelId) => {
    // This is the same guard used by the async workspace selection callbacks.
    if (isWorkspaceSelectionAuthorityCurrent(authority, workspaceId)) selectedChannel = channelId
  })

  // Desktop identity transitions increment the module-level store before
  // disposing the old provider; this token remains readable afterward.
  workspaceStore.getState().invalidateConversationAudience(workspaceId)
  result.resolve('guest-only-channel')
  await lateSelection

  expect(selectedChannel).toBeUndefined()
  expect(isWorkspaceSelectionAuthorityCurrent(authority, workspaceId)).toBeFalse()
})
