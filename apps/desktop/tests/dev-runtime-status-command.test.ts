// The shell answers whether it composed its Dev Runtime host. A host that could not compose
// (the OS credential store is unavailable) reports one fixed, typed reason and nothing else:
// the store's own message never reaches the renderer.
import { describe, expect, test } from 'bun:test'

import {
  IDENTITY_COMMANDS,
  createIdentityCommandSurface,
  localDataProblem,
  type DevRuntimeStatus,
} from '../shell/src/dev-runtime/channel/identity-commands'
import { DevAuthorityError } from '../shell/src/dev-runtime/authority'
import type { DesktopIdentityAuthority } from '../shell/src/dev-runtime/channel/identity'

const identity = { onBindingChanged: () => () => undefined } as unknown as DesktopIdentityAuthority

function surface(runtimeStatus?: () => DevRuntimeStatus) {
  return createIdentityCommandSurface({
    identity,
    issueRehandshake: () => 'unused',
    ...(runtimeStatus ? { runtimeStatus } : {}),
  })
}

describe('desktop_dev_runtime_status', () => {
  test('is part of the identity command family', () => {
    expect(IDENTITY_COMMANDS).toContain('desktop_dev_runtime_status')
    expect(surface().handles('desktop_dev_runtime_status')).toBe(true)
  })

  test('a shell that always composes answers ready', async () => {
    expect(await surface().invoke('desktop_dev_runtime_status')).toEqual({
      ok: true,
      value: { status: 'ready' },
    })
  })

  test('a host that could not compose reports the fixed reason and no detail', async () => {
    const reply = await surface(() => ({
      status: 'unavailable',
      reason: 'credential_store_unavailable',
    })).invoke('desktop_dev_runtime_status')
    expect(reply).toEqual({
      ok: true,
      value: { status: 'unavailable', reason: 'credential_store_unavailable' },
    })
    expect(Object.keys((reply as { value: object }).value).toSorted()).toEqual(['reason', 'status'])
  })

  test('it follows the live composition, so a recomposition that succeeds reads ready', async () => {
    let composed = false
    const commands = surface(() =>
      composed
        ? { status: 'ready' }
        : { status: 'unavailable', reason: 'credential_store_unavailable' }
    )
    expect(await commands.invoke('desktop_dev_runtime_status')).toMatchObject({
      value: { status: 'unavailable' },
    })
    composed = true
    expect(await commands.invoke('desktop_dev_runtime_status')).toMatchObject({
      value: { status: 'ready' },
    })
  })

  test('a damaged or newer local store is named; any other failure is not a data problem', () => {
    expect(localDataProblem(new DevAuthorityError('corrupt_state', 'store'))).toBe('corrupt_state')
    expect(localDataProblem(new DevAuthorityError('unsupported_version', 'store'))).toBe(
      'unsupported_version'
    )
    expect(localDataProblem(new DevAuthorityError('not_found', 'store'))).toBeUndefined()
    expect(localDataProblem(new Error('corrupt_state'))).toBeUndefined()
  })
})
