// A refused reply names where in the reply the bad value sits, so a host bug reads as one field.
import { expect, test } from 'bun:test'

import { decodeDevReply } from '../src/dev-runtime'
import { decodeNewProjectResult } from '../src/dev-runtime-registry-dto'

test('a bad project in a createNew reply is reported under the reply path', () => {
  expect(() =>
    decodeNewProjectResult({ project: { id: 'not-a-uuid' }, workspaceRoot: '/work/new' })
  ).toThrow(/^reply\.value\.project\.scope: /)
  expect(() =>
    decodeNewProjectResult({ project: null, workspaceRoot: '/work/new' }, 'answer')
  ).toThrow(/^answer\.project: /)
})

test('a bad plan inside a janitor plan reply is reported under the reply path', () => {
  const reply = {
    schemaVersion: 1,
    operation: 'dev.resources.janitorPlan',
    requestId: '00000000-0000-4000-8000-000000000001',
    ok: true,
    value: { plan: { id: 'not-a-uuid' }, items: [], observedAt: '2026-11-13T10:00:00.000Z' },
    observedAt: '2026-11-13T10:00:00.000Z',
  }
  expect(() => decodeDevReply(reply)).toThrow(/^reply\.value\.plan\.operation: /)
})
