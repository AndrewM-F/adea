// Without a keyring the desktop keeps the workspace sealed. The Agent view says which piece is
// missing and how to fix it, not that something interrupted it.
import { afterAll, afterEach, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { ApiClientError } = await import('@adea-ai/api-client')
const { WorkspaceError } = await import('../../src/workspace-states')

let dispose: (() => void) | undefined
afterEach(() => {
  dispose?.()
  document.body.innerHTML = ''
})
afterAll(async () => {
  await GlobalRegistrator.unregister()
})

function shown(error: unknown) {
  const root = document.createElement('div')
  document.body.append(root)
  dispose = render(() => <WorkspaceError error={error} retry={() => undefined} />, root)
  return { text: root.textContent ?? '', retry: root.querySelector('button') !== null }
}
const refused = (reason?: string) =>
  new ApiClientError('', 503, 'credential_store_unavailable', reason)

test('a missing keyring program is named, with the fix instead of Retry', () => {
  const { text, retry } = shown(refused('no_secret_service'))
  expect(text).toContain('ADEA needs your system keyring')
  expect(text).toContain('No keyring program is running. Install and start one')
  expect(text).toContain('restart ADEA')
  expect(retry).toBe(false)
})

test('a keyring that did not say why can still be retried', () => {
  const { text, retry } = shown(refused())
  expect(text).toContain('Unlock it, then restart ADEA')
  expect(retry).toBe(true)
})

test('any other failure keeps its own words', () => {
  const { text, retry } = shown(new ApiClientError('', 503, 'workspace_unavailable'))
  expect(text).toContain('Something interrupted the workspace')
  expect(retry).toBe(true)
})
