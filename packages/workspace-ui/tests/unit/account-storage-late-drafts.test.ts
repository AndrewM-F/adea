// Signing out deletes the account's stored state while its workspace is still on screen. Closing
// that workspace saves its latest drafts once more, after the delete: they must not stay on the
// device for whoever opens the app next.
import { afterEach, beforeEach, expect, jest, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { createComponent, createRenderEffect, createRoot, flush } from 'solid-js'
import { workspaceStore } from '@adea-ai/state'

import {
  ACCOUNT_STORAGE_OWNER_KEY,
  reconcileAccountStorage,
  resetAccountStorageForTests,
  signOutAccountStorage,
} from '../../src/account-storage'
import {
  WorkspacePersistenceProvider,
  type WorkspacePersistenceOwner,
} from '../../src/use-workspace-persistence'
import { emptyPersistedWorkspaceState } from '../../src/workspace-persistence-storage'

const ALICE = 'a600cca8-0000-4000-8000-000000000001'
const GUEST = 'd8371d8f-0000-4000-8000-000000000002'
const DRAFT = 'private draft of the last account'

beforeEach(() => {
  GlobalRegistrator.register()
  jest.useFakeTimers()
})
afterEach(async () => {
  jest.useRealTimers()
  resetAccountStorageForTests()
  workspaceStore.replaceConventionalState(emptyPersistedWorkspaceState())
  await GlobalRegistrator.unregister()
})

/** The part of a signed-in workspace that saves its drafts; resolves to the way to close it. */
async function openWorkspace(owner: WorkspacePersistenceOwner) {
  const close = createRoot((dispose) => {
    const view = createComponent(WorkspacePersistenceProvider, { owner: () => owner })
    createRenderEffect(
      () => {
        let value: unknown = view
        while (typeof value === 'function') value = value()
      },
      () => undefined
    )
    return dispose
  })
  await settle()
  return async () => {
    close()
    await settle()
  }
}
const settle = async () => {
  // A flush the last test left scheduled never runs here, so nothing would mount without this one.
  flush()
  for (let step = 0; step < 40; step += 1) {
    jest.advanceTimersByTime(10)
    await Promise.resolve()
  }
}
const stored = () =>
  Array.from({ length: localStorage.length }, (_, index) =>
    localStorage.getItem(localStorage.key(index)!)
  ).join('\n')

const signedOut = (signedOutIsFinal: boolean, principalId: string | null = null) =>
  reconcileAccountStorage({ authenticated: false, principalId, signedOutIsFinal })

test('the desktop window that signed out keeps no draft of the account it closed', async () => {
  reconcileAccountStorage({ authenticated: true, principalId: ALICE, signedOutIsFinal: false })
  const close = await openWorkspace({ kind: 'principal', id: ALICE })
  workspaceStore.getState().setDraft('channel', DRAFT)
  signOutAccountStorage()
  await close()
  expect(stored()).toContain(DRAFT)
  signedOut(false)
  expect(stored()).not.toContain(DRAFT)
})

test('a window that signed out never deletes what another window’s new account saved', () => {
  signOutAccountStorage()
  localStorage.setItem(ACCOUNT_STORAGE_OWNER_KEY, GUEST)
  localStorage.setItem('adea:prompt-templates:v1', '["theirs"]')
  signedOut(false)
  expect(localStorage.getItem('adea:prompt-templates:v1')).toBe('["theirs"]')
})

test('the page that opens after a web sign-out deletes what the last page saved as it went', async () => {
  reconcileAccountStorage({ authenticated: true, principalId: ALICE, signedOutIsFinal: true })
  const close = await openWorkspace({ kind: 'principal', id: ALICE })
  workspaceStore.getState().setDraft('channel', DRAFT)
  signOutAccountStorage()
  window.dispatchEvent(new Event('pagehide'))
  await close()
  // The next page: this module starts over.
  resetAccountStorageForTests()
  signedOut(true)
  expect(stored()).not.toContain(DRAFT)
})

test('a guest’s own drafts outlive a reload, signed out', async () => {
  signedOut(true, GUEST)
  const close = await openWorkspace({ kind: 'principal', id: GUEST })
  workspaceStore.getState().setDraft('channel', 'a guest draft')
  await close()
  resetAccountStorageForTests()
  signedOut(true, GUEST)
  expect(stored()).toContain('a guest draft')
})
