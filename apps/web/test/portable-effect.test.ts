// Pins the portable workspace API responses (F8, card 82c) without a database. Every assertion is
// the status, body and the security-relevant headers of one response the route wrappers return.
// The database-backed branches (export 404 denied, export 413 too_large, import 201, 403, 404, 409,
// 422 unresolved_users and digest_mismatch, 500 verification_failed) are pinned by
// test/integration/portable-workspace-routes.test.ts and portable-export-authenticated-path.test.ts.

import { expect, mock, test } from 'bun:test'
import type { AgentHqDatabase } from '@adea-ai/db'

import type { WorkspacePrincipalResolution } from '../src/server/workspace-principal'

// The server module imports `server-only`, which throws outside a Server Component graph. The unit
// lane runs without the react-server condition, so the marker is replaced with an empty module.
mock.module('server-only', () => ({}))
const { PORTABLE_API_MAX_BYTES, portableImportResponse, portableWorkspaceExportResponse } =
  await import('../src/server/portable-workspace-request')

const userId = '11111111-1111-4111-8111-111111111111'
const workspaceId = '22222222-2222-4222-8222-222222222222'
const principal: WorkspacePrincipalResolution = {
  principal: { kind: 'user', userId },
  temporary: true,
  sessionRotated: false,
  clearTemporaryCredential: false,
}
// No database call is reached on these paths: the export refuses the id before it, and the
// import checks creation permission and the body before the bundle is validated.
const unusedDatabase = {} as AgentHqDatabase
const allow = async () => true
const deny = async () => false

const NO_STORE = { 'cache-control': 'private, no-store', 'x-content-type-options': 'nosniff' }

function jsonPost(body: string, headers: Record<string, string> = {}) {
  return new Request('http://localhost/api/v1/portable-imports', {
    body,
    headers: { 'content-type': 'application/json', ...headers },
    method: 'POST',
  })
}

test('export refuses a malformed workspace id with 400 invalid_request', async () => {
  const request = new Request('http://localhost/api/v1/workspaces/x/portable-export')
  const response = await portableWorkspaceExportResponse(
    request,
    unusedDatabase,
    principal,
    'not-a-uuid'
  )
  expect(response.status).toBe(400)
  expect(response.headers.get('content-type')).toContain('application/json')
  expect(await response.json()).toEqual({ code: 'invalid_request', message: 'Invalid request' })
})

test('import refuses a caller who may not create workspaces with 404 workspace_unavailable', async () => {
  const response = await portableImportResponse(jsonPost('{}'), unusedDatabase, principal, deny)
  expect(response.status).toBe(404)
  expect(await response.json()).toEqual({
    code: 'workspace_unavailable',
    message: 'Workspace unavailable',
  })
})

test('import answers 413 too_large with the byte bound and no-store headers when Content-Length is over the bound', async () => {
  const response = await portableImportResponse(
    jsonPost('{}', { 'content-length': String(PORTABLE_API_MAX_BYTES + 1) }),
    unusedDatabase,
    principal,
    allow
  )
  expect(response.status).toBe(413)
  expect(response.headers.get('cache-control')).toBe(NO_STORE['cache-control'])
  expect(response.headers.get('x-content-type-options')).toBe('nosniff')
  expect(await response.json()).toEqual({ error: 'too_large', maxBytes: PORTABLE_API_MAX_BYTES })
})

test('import answers 400 invalid_request for a body that is not JSON', async () => {
  const response = await portableImportResponse(
    jsonPost('{not json'),
    unusedDatabase,
    principal,
    allow
  )
  expect(response.status).toBe(400)
  expect(await response.json()).toEqual({ code: 'invalid_request', message: 'Invalid request' })
})

test('import answers 422 invalid_document with capped issues for a bundle that fails validation', async () => {
  const response = await portableImportResponse(
    jsonPost(JSON.stringify({ format: 'not-a-portable-bundle' })),
    unusedDatabase,
    principal,
    allow
  )
  expect(response.status).toBe(422)
  const body = (await response.json()) as { error: string; issues: unknown[] }
  expect(body.error).toBe('invalid_document')
  expect(Array.isArray(body.issues)).toBe(true)
  expect(body.issues.length).toBeLessThanOrEqual(50)
})

test('an unexpected database failure is not mapped: the original error propagates', async () => {
  const request = new Request('http://localhost/api/v1/workspaces/x/portable-export')
  await expect(
    portableWorkspaceExportResponse(request, unusedDatabase, principal, workspaceId)
  ).rejects.toBeInstanceOf(TypeError)
})
