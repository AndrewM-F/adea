// Pins the status, headers and JSON body of the content-ref, artifact, artifact-grant and
// artifact-reference routes (success and each error path) before the family moves onto the Effect
// request boundary (adea#286). The DB store calls and the principal/authorization seams are
// replaced; the route modules, the request scope, the desktop guard and the response helpers are
// the real ones.
import { withNativeAuthorityPorts } from './helpers/native-authority-ports'
import { beforeEach, describe, expect, mock, test } from 'bun:test'
import { Effect } from 'effect'

import { requestDatabaseLayer } from '../src/server/effect/database'

const WORKSPACE_ID = '00000000-0000-4000-8000-0000000000aa'
const OTHER_WORKSPACE_ID = '00000000-0000-4000-8000-0000000000bb'
const CONTENT_ID = '00000000-0000-4000-8000-0000000000c1'
const ARTIFACT_ID = '00000000-0000-4000-8000-0000000000a1'
const PRINCIPAL = { kind: 'user' as const, userId: 'user-1' }
const CHECKSUM = 'c'.repeat(64)
const DIGEST = 'd'.repeat(64)
const GRANT_ID = 'grant-1'

const CONTENT_REF = { id: CONTENT_ID, revision: 2 }
const ARTIFACT = { id: ARTIFACT_ID, workspaceId: WORKSPACE_ID, version: 1 }
const GRANT_STATE = {
  artifactId: ARTIFACT_ID,
  audienceWorkspaceId: OTHER_WORKSPACE_ID,
  checksumSha256: CHECKSUM,
  grantId: GRANT_ID,
  revision: 1,
  revoked: false,
  sourceWorkspaceId: WORKSPACE_ID,
  version: 1,
}
const TARGET = {
  artifactId: ARTIFACT_ID,
  audienceWorkspaceId: OTHER_WORKSPACE_ID,
  checksumSha256: CHECKSUM,
  sourceWorkspaceId: WORKSPACE_ID,
  version: 1,
}

mock.module('server-only', () => ({}))
mock.module('@tanstack/solid-router', () => ({
  createFileRoute: (path: string) => (options: unknown) => ({ path, options }),
}))

// What each seam was asked, and what it should do next.
type Call = { args: unknown[]; name: string }
const calls: Call[] = []
const failures = new Map<string, unknown>()
let principalMode: string | null = null
let grantMode: 'issued' | 'audience' = 'issued'
let referenceMode: 'ok' | 'held' = 'ok'
let grantOutcome: 'registered' | 'replayed' = 'registered'

const recordCall = (name: string, args: unknown[]) => {
  calls.push({ args, name })
  if (failures.has('store')) throw failures.get('store')
}

const actualDb = await import('@adea-ai/db')
mock.module('@adea-ai/db', () => ({
  ...actualDb,
  createArtifact: async (...args: unknown[]) => {
    recordCall('createArtifact', args)
    return ARTIFACT
  },
  createContentRef: async (...args: unknown[]) => {
    recordCall('createContentRef', args)
    return CONTENT_REF
  },
  getContentRefForUser: async (...args: unknown[]) => {
    recordCall('getContentRefForUser', args)
    if (failures.has('missing')) return null
    return CONTENT_REF
  },
  listArtifactsForUser: async (...args: unknown[]) => {
    recordCall('listArtifactsForUser', args)
    return [ARTIFACT]
  },
  updateContentRef: async (...args: unknown[]) => {
    recordCall('updateContentRef', args)
    return CONTENT_REF
  },
  registerArtifactReferenceGrant: async (...args: unknown[]) => {
    recordCall('registerArtifactReferenceGrant', args)
    return { outcome: grantOutcome, state: stateFor() }
  },
  regrantArtifactReferenceGrant: async (...args: unknown[]) => {
    recordCall('regrantArtifactReferenceGrant', args)
    return { outcome: 'registered', state: { ...stateFor(), revision: 2 } }
  },
  revokeArtifactReferenceGrant: async (...args: unknown[]) => {
    recordCall('revokeArtifactReferenceGrant', args)
    if (failures.has('missing-grant')) return null
    return { ...stateFor(), revoked: true }
  },
  publishArtifactReference: async (...args: unknown[]) => {
    recordCall('publishArtifactReference', args)
    if (referenceMode === 'held')
      return { decision: { ok: false, reason: 'grant_missing', stage: 'grant' } }
    return { decision: { ok: true, target: TARGET } }
  },
  retrieveArtifactReference: async (...args: unknown[]) => {
    recordCall('retrieveArtifactReference', args)
    if (referenceMode === 'held')
      return { decision: { ok: false, reason: 'grant_revoked', stage: 'grant' }, evidence: null }
    return {
      decision: { ok: true, target: TARGET },
      evidence: {
        availability: 'available',
        checksumSha256: CHECKSUM,
        id: ARTIFACT_ID,
        sensitivity: 'workspace',
        version: 1,
        workspaceId: WORKSPACE_ID,
      },
    }
  },
}))

function stateFor() {
  return grantMode === 'issued'
    ? GRANT_STATE
    : { ...GRANT_STATE, sourceWorkspaceId: OTHER_WORKSPACE_ID }
}

const DATABASE = { label: 'application-database' }
const applicationDatabaseMock = () => {
  calls.push({ args: [], name: 'applicationDatabase' })
  return DATABASE
}
mock.module('../src/server/database', () => ({
  provideRequestDatabase: <A, E, R>(program: Effect.Effect<A, E, R>) =>
    Effect.provide(program, requestDatabaseLayer(applicationDatabaseMock)),
}))

const actualPrincipal = await import('../src/server/workspace-principal')
mock.module(
  '../src/server/workspace-principal',
  withNativeAuthorityPorts(() => ({
    ...actualPrincipal,
    resolveWorkspacePrincipal: async (_request: Request) => {
      calls.push({ args: [], name: 'resolveWorkspacePrincipal' })
      if (principalMode === 'outage') throw new Error('session store down')
      if (principalMode === 'none') return null
      const temporary = principalMode === 'temporary'
      return {
        clearTemporaryCredential: false,
        ...(temporary
          ? { createdCredential: 'created-credential', expiresAt: new Date('2031-01-01T00:00:00Z') }
          : {}),
        principal: PRINCIPAL,
        sessionRotated: false,
        temporary,
      }
    },
  }))
)

const actualAuthorization = await import('../src/server/workspace-authorization')
mock.module(
  '../src/server/workspace-authorization',
  withNativeAuthorityPorts(() => ({
    ...actualAuthorization,
    authorizeWorkspace: async (_principal: unknown, permission: string, workspaceId: string) => {
      calls.push({ args: [permission, workspaceId], name: 'authorizeWorkspace' })
      return { allowed: !failures.has('authorize') }
    },
  }))
)

type Handler = (context: { request: Request; params: Record<string, string> }) => Promise<Response>
type Handlers = Record<string, Handler>
const load = async (path: string) => (await import(path)).Route.options.server.handlers as Handlers

const base = '../src/start/routes/api/v1/workspaces/$workspaceId'
const contentRefsRoute = await load(`${base}/content-refs`)
const contentRefRoute = await load(`${base}/content-refs/$contentId`)
const artifactsRoute = await load(`${base}/artifacts`)
const grantsRoute = await load(`${base}/artifact-grants`)
const regrantRoute = await load(`${base}/artifact-grants/$grantId/regrant`)
const revokeRoute = await load(`${base}/artifact-grants/$grantId/revoke`)
const referencesRoute = await load(`${base}/artifact-references`)

type Options = {
  body?: string | unknown
  headers?: Record<string, string>
  principal?: 'user' | 'temporary' | 'none' | 'outage'
  authz?: 'allow' | 'deny'
  store?: unknown
  origin?: string
  desktop?: boolean
  missing?: boolean
  missingGrant?: boolean
  reference?: 'ok' | 'held'
  replay?: boolean
  grant?: 'issued' | 'audience'
}

function send(method: string, path: string, options: Options = {}): Request {
  const headers = new Headers(options.headers ?? {})
  principalMode = options.principal ?? 'user'
  grantMode = options.grant ?? 'issued'
  referenceMode = options.reference ?? 'ok'
  grantOutcome = options.replay ? 'replayed' : 'registered'
  if (options.desktop) headers.set('x-adea-client', 'desktop')
  if (options.origin) headers.set('origin', options.origin)
  if (options.authz === 'deny') failures.set('authorize', 'deny')
  if (options.store !== undefined) failures.set('store', options.store)
  if (options.missing) failures.set('missing', true)
  if (options.missingGrant) failures.set('missing-grant', true)
  let body: string | undefined
  if (options.body !== undefined) {
    headers.set('content-type', 'application/json')
    body = typeof options.body === 'string' ? options.body : JSON.stringify(options.body)
  }
  return new Request(`https://adea.test${path}`, { body, headers, method })
}

async function snapshot(response: Response) {
  return {
    body: await response.json().catch(() => null),
    cacheControl: response.headers.get('cache-control'),
    contentType: response.headers.get('content-type'),
    setCookie: response.headers.get('set-cookie'),
    status: response.status,
  }
}

const basePath = `/api/v1/workspaces/${WORKSPACE_ID}`
const contentPath = `${basePath}/content-refs`
const contentItemPath = `${contentPath}/${CONTENT_ID}`
const artifactsPath = `${basePath}/artifacts`
const grantsPath = `${basePath}/artifact-grants`
const regrantPath = `${grantsPath}/${GRANT_ID}/regrant`
const revokePath = `${grantsPath}/${GRANT_ID}/revoke`
const referencesPath = `${basePath}/artifact-references`
const params = { workspaceId: WORKSPACE_ID }
const unavailable = { code: 'workspace_unavailable', message: 'Workspace unavailable' }
const invalid = { code: 'invalid_request', message: 'Invalid request' }
const json = { cacheControl: null, contentType: 'application/json;charset=utf-8', setCookie: null }

const contentCreateBody = {
  contentType: 'message_body',
  digestSha256: DIGEST,
  id: CONTENT_ID,
  keyVersion: 1,
  schemaVersion: 1,
  sensitivity: 'sensitive',
  storagePolicy: 'local_authority',
  synchronizationPolicy: 'local_only',
  availability: 'available',
}
const contentUpdateBody = {
  availability: 'available',
  digestSha256: DIGEST,
  expectedRevision: 1,
  keyVersion: 1,
  revision: 2,
}
const artifactCreateBody = {
  checksumSha256: CHECKSUM,
  filename: 'notes.txt',
  location: { reference: 'object-key-1', type: 'object_store' },
  mediaType: 'text/plain',
  sizeBytes: 3,
  sourceArtifactRef: 'source-1',
  sourcePrincipal: PRINCIPAL,
}
const grantBody = {
  artifactId: ARTIFACT_ID,
  audienceWorkspaceId: OTHER_WORKSPACE_ID,
  checksumSha256: CHECKSUM,
  expiresAt: null,
  grantId: GRANT_ID,
  version: 1,
}
const referenceBody = { grantId: GRANT_ID, revision: 1, target: TARGET }
const referenceQuery = `?artifactId=${ARTIFACT_ID}&checksumSha256=${CHECKSUM}&grantId=${GRANT_ID}&revision=1&sourceWorkspaceId=${WORKSPACE_ID}&version=1`

beforeEach(() => {
  calls.length = 0
  failures.clear()
  principalMode = null
  grantMode = 'issued'
  referenceMode = 'ok'
  grantOutcome = 'registered'
})

describe('content-refs POST', () => {
  test('creates the content ref and answers 201', async () => {
    const response = await contentRefsRoute.POST!({
      request: send('POST', contentPath, { body: contentCreateBody }),
      params,
    })
    expect(await snapshot(response)).toEqual({
      ...json,
      body: { contentRef: CONTENT_REF },
      status: 201,
    })
    expect(calls.find((call) => call.name === 'createContentRef')?.args).toEqual([
      DATABASE,
      WORKSPACE_ID,
      PRINCIPAL,
      contentCreateBody,
    ])
    expect(calls.find((call) => call.name === 'authorizeWorkspace')?.args).toEqual([
      'workspace.update',
      WORKSPACE_ID,
    ])
  })

  test('sets the session cookie for a temporary principal', async () => {
    const response = await contentRefsRoute.POST!({
      request: send('POST', contentPath, { body: contentCreateBody, principal: 'temporary' }),
      params,
    })
    expect((await snapshot(response)).setCookie).toContain('created-credential')
  })

  test('answers 401 without a principal', async () => {
    const response = await contentRefsRoute.POST!({
      request: send('POST', contentPath, { body: contentCreateBody, principal: 'none' }),
      params,
    })
    expect(await snapshot(response)).toMatchObject({ body: unavailable, status: 401 })
    expect(calls.some((call) => call.name === 'createContentRef')).toBe(false)
  })

  test('answers 404 when the workspace is denied for update', async () => {
    const response = await contentRefsRoute.POST!({
      request: send('POST', contentPath, { body: contentCreateBody, authz: 'deny' }),
      params,
    })
    expect(await snapshot(response)).toMatchObject({ body: unavailable, status: 404 })
  })

  test('answers 403 from the desktop origin guard before resolving the principal', async () => {
    const response = await contentRefsRoute.POST!({
      request: send('POST', contentPath, {
        body: contentCreateBody,
        desktop: true,
        origin: 'https://evil.test',
      }),
      params,
    })
    expect(response.status).toBe(403)
    expect(calls.some((call) => call.name === 'resolveWorkspacePrincipal')).toBe(false)
  })

  test.each([
    ['unparseable JSON', '{nope'],
    ['an unknown key', { ...contentCreateBody, extra: 1 }],
    ['a bad digest', { ...contentCreateBody, digestSha256: 'short' }],
    ['a foreign storage policy', { ...contentCreateBody, storagePolicy: 'remote' }],
    ['an array', ['x']],
  ])('answers 400 for %s before any store call', async (_label, body) => {
    const response = await contentRefsRoute.POST!({
      request: send('POST', contentPath, { body }),
      params,
    })
    expect(await snapshot(response)).toMatchObject({ body: invalid, status: 400 })
    expect(calls.some((call) => call.name === 'createContentRef')).toBe(false)
  })

  test('answers 409 content_ref_conflict on a conflict', async () => {
    const response = await contentRefsRoute.POST!({
      request: send('POST', contentPath, {
        body: contentCreateBody,
        store: new Error('metadata conflict'),
      }),
      params,
    })
    expect(await snapshot(response)).toMatchObject({
      body: { code: 'content_ref_conflict', message: 'Content metadata conflict' },
      status: 409,
    })
  })

  test('answers 404 when the store reports the workspace unavailable', async () => {
    const response = await contentRefsRoute.POST!({
      request: send('POST', contentPath, {
        body: contentCreateBody,
        store: new Error('store unavailable'),
      }),
      params,
    })
    expect(await snapshot(response)).toMatchObject({ body: unavailable, status: 404 })
  })

  test('answers 400 for any other store failure', async () => {
    const response = await contentRefsRoute.POST!({
      request: send('POST', contentPath, { body: contentCreateBody, store: new Error('boom') }),
      params,
    })
    expect(await snapshot(response)).toMatchObject({ body: invalid, status: 400 })
  })

  test('answers 400 for a non-Error store failure', async () => {
    const response = await contentRefsRoute.POST!({
      request: send('POST', contentPath, { body: contentCreateBody, store: 'plain string' }),
      params,
    })
    expect(await snapshot(response)).toMatchObject({ body: invalid, status: 400 })
  })
})

describe('content-ref item GET', () => {
  test('answers the content ref with private no-store caching', async () => {
    const response = await contentRefRoute.GET!({
      request: send('GET', contentItemPath),
      params: { ...params, contentId: CONTENT_ID },
    })
    expect(await snapshot(response)).toEqual({
      body: { contentRef: CONTENT_REF },
      cacheControl: 'private, no-store',
      contentType: 'application/json;charset=utf-8',
      setCookie: null,
      status: 200,
    })
    expect(calls.find((call) => call.name === 'getContentRefForUser')?.args).toEqual([
      DATABASE,
      WORKSPACE_ID,
      CONTENT_ID,
      PRINCIPAL,
    ])
  })

  test('answers 404 before resolving the principal when the id is not a UUID', async () => {
    const response = await contentRefRoute.GET!({
      request: send('GET', `${contentPath}/nope`),
      params: { ...params, contentId: 'nope' },
    })
    expect(await snapshot(response)).toMatchObject({ body: unavailable, status: 404 })
    expect(calls.some((call) => call.name === 'resolveWorkspacePrincipal')).toBe(false)
  })

  test('answers 401 without a principal', async () => {
    const response = await contentRefRoute.GET!({
      request: send('GET', contentItemPath, { principal: 'none' }),
      params: { ...params, contentId: CONTENT_ID },
    })
    expect(await snapshot(response)).toMatchObject({ body: unavailable, status: 401 })
  })

  test('answers 404 when the workspace is denied for read', async () => {
    const response = await contentRefRoute.GET!({
      request: send('GET', contentItemPath, { authz: 'deny' }),
      params: { ...params, contentId: CONTENT_ID },
    })
    expect(await snapshot(response)).toMatchObject({ body: unavailable, status: 404 })
    expect(calls.find((call) => call.name === 'authorizeWorkspace')?.args).toEqual([
      'workspace.read',
      WORKSPACE_ID,
    ])
  })

  test('answers 404 when no content ref is found', async () => {
    const response = await contentRefRoute.GET!({
      request: send('GET', contentItemPath, { missing: true }),
      params: { ...params, contentId: CONTENT_ID },
    })
    expect(await snapshot(response)).toMatchObject({ body: unavailable, status: 404 })
  })

  test('lets a store failure escape as the original error', async () => {
    await expect(
      contentRefRoute.GET!({
        request: send('GET', contentItemPath, { store: new Error('db down') }),
        params: { ...params, contentId: CONTENT_ID },
      })
    ).rejects.toThrow('db down')
  })
})

describe('content-ref item PATCH', () => {
  test('updates the content ref and answers 200 without caching headers', async () => {
    const response = await contentRefRoute.PATCH!({
      request: send('PATCH', contentItemPath, { body: contentUpdateBody }),
      params: { ...params, contentId: CONTENT_ID },
    })
    expect(await snapshot(response)).toEqual({
      ...json,
      body: { contentRef: CONTENT_REF },
      status: 200,
    })
    expect(calls.find((call) => call.name === 'updateContentRef')?.args).toEqual([
      DATABASE,
      WORKSPACE_ID,
      CONTENT_ID,
      PRINCIPAL,
      contentUpdateBody,
    ])
  })

  test('answers 404 before resolving the principal when the id is not a UUID', async () => {
    const response = await contentRefRoute.PATCH!({
      request: send('PATCH', `${contentPath}/nope`, { body: contentUpdateBody }),
      params: { ...params, contentId: 'nope' },
    })
    expect(await snapshot(response)).toMatchObject({ body: unavailable, status: 404 })
    expect(calls.some((call) => call.name === 'resolveWorkspacePrincipal')).toBe(false)
  })

  test('answers 401 without a principal', async () => {
    const response = await contentRefRoute.PATCH!({
      request: send('PATCH', contentItemPath, { body: contentUpdateBody, principal: 'none' }),
      params: { ...params, contentId: CONTENT_ID },
    })
    expect(await snapshot(response)).toMatchObject({ body: unavailable, status: 401 })
  })

  test('answers 404 when the workspace is denied for update', async () => {
    const response = await contentRefRoute.PATCH!({
      request: send('PATCH', contentItemPath, { body: contentUpdateBody, authz: 'deny' }),
      params: { ...params, contentId: CONTENT_ID },
    })
    expect(await snapshot(response)).toMatchObject({ body: unavailable, status: 404 })
  })

  test.each([
    ['unparseable JSON', '{nope'],
    ['a missing field', { ...contentUpdateBody, keyVersion: undefined }],
    ['a skipped revision', { ...contentUpdateBody, revision: 5 }],
  ])('answers 400 for %s before any store call', async (_label, body) => {
    const response = await contentRefRoute.PATCH!({
      request: send('PATCH', contentItemPath, { body }),
      params: { ...params, contentId: CONTENT_ID },
    })
    expect(await snapshot(response)).toMatchObject({ body: invalid, status: 400 })
    expect(calls.some((call) => call.name === 'updateContentRef')).toBe(false)
  })

  test('answers 409 content_ref_conflict on a conflict', async () => {
    const response = await contentRefRoute.PATCH!({
      request: send('PATCH', contentItemPath, {
        body: contentUpdateBody,
        store: new Error('revision conflict'),
      }),
      params: { ...params, contentId: CONTENT_ID },
    })
    expect(await snapshot(response)).toMatchObject({
      body: { code: 'content_ref_conflict', message: 'Content metadata conflict' },
      status: 409,
    })
  })

  test('answers 404 when the store reports the workspace unavailable', async () => {
    const response = await contentRefRoute.PATCH!({
      request: send('PATCH', contentItemPath, {
        body: contentUpdateBody,
        store: new Error('content unavailable'),
      }),
      params: { ...params, contentId: CONTENT_ID },
    })
    expect(await snapshot(response)).toMatchObject({ body: unavailable, status: 404 })
  })

  test('answers 400 for any other store failure', async () => {
    const response = await contentRefRoute.PATCH!({
      request: send('PATCH', contentItemPath, {
        body: contentUpdateBody,
        store: new Error('boom'),
      }),
      params: { ...params, contentId: CONTENT_ID },
    })
    expect(await snapshot(response)).toMatchObject({ body: invalid, status: 400 })
  })
})

describe('artifacts GET', () => {
  test('lists the artifacts with private no-store caching', async () => {
    const response = await artifactsRoute.GET!({ request: send('GET', artifactsPath), params })
    expect(await snapshot(response)).toEqual({
      body: [ARTIFACT],
      cacheControl: 'private, no-store',
      contentType: 'application/json;charset=utf-8',
      setCookie: null,
      status: 200,
    })
    expect(calls.find((call) => call.name === 'listArtifactsForUser')?.args).toEqual([
      DATABASE,
      WORKSPACE_ID,
      PRINCIPAL,
      { includeDeleted: false },
    ])
  })

  test('passes includeDeleted only when asked for true', async () => {
    await artifactsRoute.GET!({
      request: send('GET', `${artifactsPath}?includeDeleted=true`),
      params,
    })
    expect(calls.find((call) => call.name === 'listArtifactsForUser')?.args[3]).toEqual({
      includeDeleted: true,
    })
  })

  test('answers 401 without a principal', async () => {
    const response = await artifactsRoute.GET!({
      request: send('GET', artifactsPath, { principal: 'none' }),
      params,
    })
    expect(await snapshot(response)).toMatchObject({ body: unavailable, status: 401 })
  })

  test('answers 404 when the workspace is denied', async () => {
    const response = await artifactsRoute.GET!({
      request: send('GET', artifactsPath, { authz: 'deny' }),
      params,
    })
    expect(await snapshot(response)).toMatchObject({ body: unavailable, status: 404 })
  })

  test('answers 403 from the desktop origin guard', async () => {
    const response = await artifactsRoute.GET!({
      request: send('GET', artifactsPath, { desktop: true, origin: 'https://evil.test' }),
      params,
    })
    expect(response.status).toBe(403)
    expect(calls.some((call) => call.name === 'resolveWorkspacePrincipal')).toBe(false)
  })

  test('answers 404 when the store reports the workspace unavailable', async () => {
    const response = await artifactsRoute.GET!({
      request: send('GET', artifactsPath, { store: new Error('workspace unavailable') }),
      params,
    })
    expect(await snapshot(response)).toMatchObject({ body: unavailable, status: 404 })
  })

  test('answers 400 for any other store failure', async () => {
    const response = await artifactsRoute.GET!({
      request: send('GET', artifactsPath, { store: new Error('boom') }),
      params,
    })
    expect(await snapshot(response)).toMatchObject({ body: invalid, status: 400 })
  })
})

describe('artifacts POST', () => {
  test('creates the artifact and answers 201', async () => {
    const response = await artifactsRoute.POST!({
      request: send('POST', artifactsPath, { body: artifactCreateBody }),
      params,
    })
    expect(await snapshot(response)).toEqual({
      ...json,
      body: { artifact: ARTIFACT },
      status: 201,
    })
    expect(calls.find((call) => call.name === 'createArtifact')?.args).toEqual([
      DATABASE,
      WORKSPACE_ID,
      PRINCIPAL,
      artifactCreateBody,
    ])
  })

  test('answers 401 without a principal and 404 when denied for update', async () => {
    const unauthenticated = await artifactsRoute.POST!({
      request: send('POST', artifactsPath, { body: artifactCreateBody, principal: 'none' }),
      params,
    })
    expect(await snapshot(unauthenticated)).toMatchObject({ body: unavailable, status: 401 })
    const denied = await artifactsRoute.POST!({
      request: send('POST', artifactsPath, { body: artifactCreateBody, authz: 'deny' }),
      params,
    })
    expect(await snapshot(denied)).toMatchObject({ body: unavailable, status: 404 })
  })

  test.each([
    ['unparseable JSON', '{nope'],
    ['a missing filename', { ...artifactCreateBody, filename: undefined }],
    ['a bad checksum', { ...artifactCreateBody, checksumSha256: 'x' }],
    ['a foreign location type', { ...artifactCreateBody, location: { reference: 'r', type: 'x' } }],
  ])('answers 400 for %s before any store call', async (_label, body) => {
    const response = await artifactsRoute.POST!({
      request: send('POST', artifactsPath, { body }),
      params,
    })
    expect(await snapshot(response)).toMatchObject({ body: invalid, status: 400 })
    expect(calls.some((call) => call.name === 'createArtifact')).toBe(false)
  })

  test('answers 409 artifact_conflict with the store message on a version conflict', async () => {
    const response = await artifactsRoute.POST!({
      request: send('POST', artifactsPath, {
        body: artifactCreateBody,
        store: new Error('artifact version conflict'),
      }),
      params,
    })
    expect(await snapshot(response)).toMatchObject({
      body: { code: 'artifact_conflict', message: 'artifact version conflict' },
      status: 409,
    })
  })

  test('answers 409 artifact_conflict on a source conflict', async () => {
    const response = await artifactsRoute.POST!({
      request: send('POST', artifactsPath, {
        body: artifactCreateBody,
        store: new Error('source conflict'),
      }),
      params,
    })
    expect(await snapshot(response)).toMatchObject({
      body: { code: 'artifact_conflict', message: 'source conflict' },
      status: 409,
    })
  })

  test('answers 404 when the store reports the workspace unavailable', async () => {
    const response = await artifactsRoute.POST!({
      request: send('POST', artifactsPath, {
        body: artifactCreateBody,
        store: new Error('unavailable'),
      }),
      params,
    })
    expect(await snapshot(response)).toMatchObject({ body: unavailable, status: 404 })
  })

  test('answers 400 for any other store failure', async () => {
    const response = await artifactsRoute.POST!({
      request: send('POST', artifactsPath, { body: artifactCreateBody, store: new Error('boom') }),
      params,
    })
    expect(await snapshot(response)).toMatchObject({ body: invalid, status: 400 })
  })
})

describe('artifact-grants POST', () => {
  test('registers a new grant and answers 201 with the issuer view', async () => {
    const response = await grantsRoute.POST!({
      request: send('POST', grantsPath, { body: grantBody }),
      params,
    })
    expect(await snapshot(response)).toEqual({
      body: { grant: GRANT_STATE, outcome: 'registered' },
      cacheControl: 'no-store',
      contentType: 'application/json;charset=utf-8',
      setCookie: null,
      status: 201,
    })
    expect(calls.find((call) => call.name === 'registerArtifactReferenceGrant')?.args).toEqual([
      DATABASE,
      WORKSPACE_ID,
      PRINCIPAL,
      {
        artifactId: ARTIFACT_ID,
        audienceWorkspaceId: OTHER_WORKSPACE_ID,
        checksumSha256: CHECKSUM,
        expiresAt: null,
        grantId: GRANT_ID,
        version: 1,
      },
    ])
  })

  test('answers 200 for a replay and redacts the grant for the audience', async () => {
    const replay = await grantsRoute.POST!({
      request: send('POST', grantsPath, { body: grantBody, grant: 'audience', replay: true }),
      params,
    })
    expect(await snapshot(replay)).toEqual({
      body: { grant: { grantId: GRANT_ID, revision: 1, revoked: false }, outcome: 'replayed' },
      cacheControl: 'no-store',
      contentType: 'application/json;charset=utf-8',
      setCookie: null,
      status: 200,
    })
  })

  test('sets the session cookie for a temporary principal', async () => {
    const response = await grantsRoute.POST!({
      request: send('POST', grantsPath, { body: grantBody, principal: 'temporary' }),
      params,
    })
    expect((await snapshot(response)).setCookie).toContain('created-credential')
  })

  test.each([
    ['unparseable JSON', '{nope'],
    ['an unknown key', { ...grantBody, locator: 'https://x.test' }],
    ['a bad checksum', { ...grantBody, checksumSha256: 'short' }],
    ['a non-positive version', { ...grantBody, version: 0 }],
    ['an empty grant id', { ...grantBody, grantId: '   ' }],
    ['a regrant-only field', { ...grantBody, expectedRevision: 1 }],
  ])('answers 400 for %s before any store call', async (_label, body) => {
    const response = await grantsRoute.POST!({
      request: send('POST', grantsPath, { body }),
      params,
    })
    expect(await snapshot(response)).toMatchObject({ body: invalid, status: 400 })
    expect(calls.some((call) => call.name === 'registerArtifactReferenceGrant')).toBe(false)
  })

  test('answers 404 without checking authority when the path workspace is not a UUID', async () => {
    const response = await grantsRoute.POST!({
      request: send('POST', `/api/v1/workspaces/nope/artifact-grants`, { body: grantBody }),
      params: { workspaceId: 'nope' },
    })
    expect(await snapshot(response)).toMatchObject({ body: unavailable, status: 404 })
    expect(calls.some((call) => call.name === 'authorizeWorkspace')).toBe(false)
  })

  test('answers 401 without a principal and 404 when the issuer is denied', async () => {
    const unauthenticated = await grantsRoute.POST!({
      request: send('POST', grantsPath, { body: grantBody, principal: 'none' }),
      params,
    })
    expect(await snapshot(unauthenticated)).toMatchObject({ body: unavailable, status: 401 })
    const denied = await grantsRoute.POST!({
      request: send('POST', grantsPath, { body: grantBody, authz: 'deny' }),
      params,
    })
    expect(await snapshot(denied)).toMatchObject({ body: unavailable, status: 404 })
  })

  test.each([
    ['grant_issuer_unauthorized', 404, unavailable],
    ['grant_unavailable', 404, unavailable],
    ['grant_workspace_inactive', 404, unavailable],
    ['grant_identity_invalid', 400, invalid],
    [
      'grant_artifact_unknown',
      404,
      { code: 'grant_artifact_unknown', message: 'Artifact reference grant artifact unknown' },
    ],
    [
      'grant_not_registered',
      404,
      { code: 'grant_not_registered', message: 'Artifact reference grant not registered' },
    ],
    [
      'grant_revoked_retry',
      409,
      {
        code: 'grant_revoked_retry',
        message:
          'Artifact reference grant registration after revocation requires an explicit regrant',
      },
    ],
    [
      'grant_revision_conflict',
      409,
      { code: 'grant_revision_conflict', message: 'Artifact reference grant revision conflict' },
    ],
  ])('maps the store refusal %s to %i', async (code, status, expected) => {
    const { ArtifactReferenceGrantError } = actualDb
    const response = await grantsRoute.POST!({
      request: send('POST', grantsPath, {
        body: grantBody,
        store: new ArtifactReferenceGrantError(code as never),
      }),
      params,
    })
    expect(await snapshot(response)).toMatchObject({ body: expected, status })
  })

  test('lets a non-grant store failure escape as the original error', async () => {
    await expect(
      grantsRoute.POST!({
        request: send('POST', grantsPath, { body: grantBody, store: new Error('db down') }),
        params,
      })
    ).rejects.toThrow('db down')
  })
})

describe('artifact-grants regrant POST', () => {
  const regrantBody = { ...grantBody, expectedRevision: 1 }

  test('restores the grant at the next revision and answers 200', async () => {
    const response = await regrantRoute.POST!({
      request: send('POST', regrantPath, { body: regrantBody }),
      params: { ...params, grantId: GRANT_ID },
    })
    expect(await snapshot(response)).toEqual({
      body: { grant: { ...GRANT_STATE, revision: 2 }, outcome: 'registered' },
      cacheControl: 'no-store',
      contentType: 'application/json;charset=utf-8',
      setCookie: null,
      status: 200,
    })
    expect(calls.find((call) => call.name === 'regrantArtifactReferenceGrant')?.args).toEqual([
      DATABASE,
      WORKSPACE_ID,
      PRINCIPAL,
      {
        artifactId: ARTIFACT_ID,
        audienceWorkspaceId: OTHER_WORKSPACE_ID,
        checksumSha256: CHECKSUM,
        expiresAt: null,
        grantId: GRANT_ID,
        version: 1,
      },
      1,
    ])
  })

  test('refuses a body that names another grant, or has no expected revision', async () => {
    const otherGrant = await regrantRoute.POST!({
      request: send('POST', regrantPath, { body: { ...regrantBody, grantId: 'other' } }),
      params: { ...params, grantId: GRANT_ID },
    })
    expect(await snapshot(otherGrant)).toMatchObject({ body: invalid, status: 400 })
    const noRevision = await regrantRoute.POST!({
      request: send('POST', regrantPath, { body: grantBody }),
      params: { ...params, grantId: GRANT_ID },
    })
    expect(await snapshot(noRevision)).toMatchObject({ body: invalid, status: 400 })
    expect(calls.some((call) => call.name === 'regrantArtifactReferenceGrant')).toBe(false)
  })

  test('answers 401 without a principal and 404 when the issuer is denied', async () => {
    const unauthenticated = await regrantRoute.POST!({
      request: send('POST', regrantPath, { body: regrantBody, principal: 'none' }),
      params: { ...params, grantId: GRANT_ID },
    })
    expect(await snapshot(unauthenticated)).toMatchObject({ body: unavailable, status: 401 })
    const denied = await regrantRoute.POST!({
      request: send('POST', regrantPath, { body: regrantBody, authz: 'deny' }),
      params: { ...params, grantId: GRANT_ID },
    })
    expect(await snapshot(denied)).toMatchObject({ body: unavailable, status: 404 })
  })

  test('answers 409 on a stale revision and leaves the grant unchanged', async () => {
    const { ArtifactReferenceGrantError } = actualDb
    const response = await regrantRoute.POST!({
      request: send('POST', regrantPath, {
        body: regrantBody,
        store: new ArtifactReferenceGrantError('grant_revision_conflict'),
      }),
      params: { ...params, grantId: GRANT_ID },
    })
    expect(await snapshot(response)).toMatchObject({
      body: {
        code: 'grant_revision_conflict',
        message: 'Artifact reference grant revision conflict',
      },
      status: 409,
    })
  })

  test('lets a non-grant store failure escape as the original error', async () => {
    await expect(
      regrantRoute.POST!({
        request: send('POST', regrantPath, { body: regrantBody, store: new Error('db down') }),
        params: { ...params, grantId: GRANT_ID },
      })
    ).rejects.toThrow('db down')
  })
})

describe('artifact-grants revoke POST', () => {
  test('revokes the grant and answers 200 with the issuer view', async () => {
    const response = await revokeRoute.POST!({
      request: send('POST', revokePath),
      params: { ...params, grantId: GRANT_ID },
    })
    expect(await snapshot(response)).toEqual({
      body: { grant: { ...GRANT_STATE, revoked: true } },
      cacheControl: 'no-store',
      contentType: 'application/json;charset=utf-8',
      setCookie: null,
      status: 200,
    })
    expect(calls.find((call) => call.name === 'authorizeWorkspace')?.args).toEqual([
      'workspace.read',
      WORKSPACE_ID,
    ])
  })

  test('answers 404 grant_not_registered when the store has no such grant', async () => {
    const response = await revokeRoute.POST!({
      request: send('POST', revokePath, { missingGrant: true }),
      params: { ...params, grantId: GRANT_ID },
    })
    expect(await snapshot(response)).toMatchObject({
      body: { code: 'grant_not_registered', message: 'Artifact reference grant not registered' },
      cacheControl: null,
      status: 404,
    })
  })

  test('answers 401 without a principal and 404 when the audience is not a bound member', async () => {
    const unauthenticated = await revokeRoute.POST!({
      request: send('POST', revokePath, { principal: 'none' }),
      params: { ...params, grantId: GRANT_ID },
    })
    expect(await snapshot(unauthenticated)).toMatchObject({ body: unavailable, status: 401 })
    const denied = await revokeRoute.POST!({
      request: send('POST', revokePath, { authz: 'deny' }),
      params: { ...params, grantId: GRANT_ID },
    })
    expect(await snapshot(denied)).toMatchObject({ body: unavailable, status: 404 })
  })

  test('answers 404 when the store reports the grant unavailable', async () => {
    const { ArtifactReferenceGrantError } = actualDb
    const response = await revokeRoute.POST!({
      request: send('POST', revokePath, {
        store: new ArtifactReferenceGrantError('grant_workspace_inactive'),
      }),
      params: { ...params, grantId: GRANT_ID },
    })
    expect(await snapshot(response)).toMatchObject({ body: unavailable, status: 404 })
  })

  test('lets a non-grant store failure escape as the original error', async () => {
    await expect(
      revokeRoute.POST!({
        request: send('POST', revokePath, { store: new Error('db down') }),
        params: { ...params, grantId: GRANT_ID },
      })
    ).rejects.toThrow('db down')
  })
})

describe('artifact-references GET', () => {
  test('answers the retrieved reference and evidence', async () => {
    const response = await referencesRoute.GET!({
      request: send('GET', `${referencesPath}${referenceQuery}`),
      params,
    })
    expect(await snapshot(response)).toEqual({
      body: {
        artifact: {
          availability: 'available',
          checksumSha256: CHECKSUM,
          id: ARTIFACT_ID,
          sensitivity: 'workspace',
          version: 1,
          workspaceId: WORKSPACE_ID,
        },
        reference: TARGET,
      },
      cacheControl: null,
      contentType: 'application/json;charset=utf-8',
      setCookie: null,
      status: 200,
    })
    expect(calls.find((call) => call.name === 'retrieveArtifactReference')?.args[1]).toEqual({
      grant: { grantId: GRANT_ID, revision: 1 },
      requestingWorkspaceId: WORKSPACE_ID,
      target: { ...TARGET, audienceWorkspaceId: WORKSPACE_ID, sourceWorkspaceId: WORKSPACE_ID },
    })
  })

  test('answers 403 with the typed denial when the reference is held', async () => {
    const response = await referencesRoute.GET!({
      request: send('GET', `${referencesPath}${referenceQuery}`, { reference: 'held' }),
      params,
    })
    expect(await snapshot(response)).toMatchObject({
      body: { code: 'artifact_reference_denied', reason: 'grant_revoked', stage: 'grant' },
      status: 403,
    })
  })

  test.each([
    ['an unknown key', `${referenceQuery}&locator=x`],
    ['a missing key', '?artifactId=x'],
  ])('answers 400 for %s before any store call', async (_label, query) => {
    const response = await referencesRoute.GET!({
      request: send('GET', `${referencesPath}${query}`),
      params,
    })
    expect(await snapshot(response)).toMatchObject({ body: invalid, status: 400 })
    expect(calls.some((call) => call.name === 'retrieveArtifactReference')).toBe(false)
  })

  test('answers 404 when the workspace is denied for read', async () => {
    const response = await referencesRoute.GET!({
      request: send('GET', `${referencesPath}${referenceQuery}`, { authz: 'deny' }),
      params,
    })
    expect(await snapshot(response)).toMatchObject({ body: unavailable, status: 404 })
  })

  test('answers 401 without a principal', async () => {
    const response = await referencesRoute.GET!({
      request: send('GET', `${referencesPath}${referenceQuery}`, { principal: 'none' }),
      params,
    })
    expect(await snapshot(response)).toMatchObject({ body: unavailable, status: 401 })
  })

  test('answers 403 from the desktop origin guard', async () => {
    const response = await referencesRoute.GET!({
      request: send('GET', `${referencesPath}${referenceQuery}`, {
        desktop: true,
        origin: 'https://evil.test',
      }),
      params,
    })
    expect(response.status).toBe(403)
    expect(calls.some((call) => call.name === 'resolveWorkspacePrincipal')).toBe(false)
  })
})

describe('artifact-references POST', () => {
  test('publishes the reference and answers 202', async () => {
    const response = await referencesRoute.POST!({
      request: send('POST', referencesPath, { body: referenceBody }),
      params,
    })
    expect(await snapshot(response)).toEqual({
      body: { reference: TARGET },
      cacheControl: null,
      contentType: 'application/json;charset=utf-8',
      setCookie: null,
      status: 202,
    })
    expect(calls.find((call) => call.name === 'publishArtifactReference')?.args[2]).toEqual(
      PRINCIPAL
    )
  })

  test('answers 403 with the typed refusal when the reference is held', async () => {
    const response = await referencesRoute.POST!({
      request: send('POST', referencesPath, { body: referenceBody, reference: 'held' }),
      params,
    })
    expect(await snapshot(response)).toMatchObject({
      body: { code: 'artifact_reference_held', reason: 'grant_missing', stage: 'grant' },
      status: 403,
    })
  })

  test.each([
    ['unparseable JSON', '{nope'],
    ['an extra body key', { ...referenceBody, locator: 'x' }],
    [
      'a target from another workspace',
      { ...referenceBody, target: { ...TARGET, sourceWorkspaceId: OTHER_WORKSPACE_ID } },
    ],
  ])('answers 400 for %s before any store call', async (_label, body) => {
    const response = await referencesRoute.POST!({
      request: send('POST', referencesPath, { body }),
      params,
    })
    expect(await snapshot(response)).toMatchObject({ body: invalid, status: 400 })
    expect(calls.some((call) => call.name === 'publishArtifactReference')).toBe(false)
  })

  test('answers 404 when the workspace is denied for read', async () => {
    const response = await referencesRoute.POST!({
      request: send('POST', referencesPath, { body: referenceBody, authz: 'deny' }),
      params,
    })
    expect(await snapshot(response)).toMatchObject({ body: unavailable, status: 404 })
    expect(calls.some((call) => call.name === 'publishArtifactReference')).toBe(false)
  })

  test('answers 401 without a principal', async () => {
    const response = await referencesRoute.POST!({
      request: send('POST', referencesPath, { body: referenceBody, principal: 'none' }),
      params,
    })
    expect(await snapshot(response)).toMatchObject({ body: unavailable, status: 401 })
  })

  test('lets a store failure escape as the original error', async () => {
    await expect(
      referencesRoute.POST!({
        request: send('POST', referencesPath, { body: referenceBody, store: new Error('db down') }),
        params,
      })
    ).rejects.toThrow('db down')
  })
})
