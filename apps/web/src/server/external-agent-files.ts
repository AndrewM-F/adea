// Short-lived copies of files a person attached in an external-agent chat. The desktop uploads the
// copy when sharing is on for that link (on by default). octy.ink can read the copy while it is
// kept. The download URL carries an unguessable token; only its SHA-256 is stored, and the file is
// tied to the link that uploaded it. Copies expire after 15 minutes and are deleted by the hourly
// sweep, not on the first download, so the agent can retry.
import {
  EXTERNAL_AGENT_SHARED_FILE_MAX_BYTES,
  readExternalAgentSharedFile,
  storeExternalAgentSharedFile,
  type AgentHqDatabase,
} from '@adea-ai/db'
import { sha256Hex } from '@adea-ai/api-client/external-agents'
import type { UserPrincipalRef } from '@adea-ai/types'

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const TOKEN = /^[A-Za-z0-9_-]{43}$/
/** Base64 of a 25 MB file, plus JSON overhead. */
const UPLOAD_BODY_MAX_BYTES = Math.ceil((EXTERNAL_AGENT_SHARED_FILE_MAX_BYTES * 4) / 3) + 4096

function base64url(bytes: Uint8Array): string {
  let binary = ''
  for (const byte of bytes) binary += String.fromCharCode(byte)
  return btoa(binary).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '')
}

function decodeBase64(text: string): Uint8Array | undefined {
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(text) || text.length % 4 !== 0) return undefined
  try {
    const binary = atob(text)
    const bytes = new Uint8Array(binary.length)
    for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index)
    return bytes
  } catch {
    return undefined
  }
}

async function readJson(request: Request): Promise<unknown> {
  const text = await request.text()
  if (new TextEncoder().encode(text).byteLength > UPLOAD_BODY_MAX_BYTES)
    throw new Error('too_large')
  return JSON.parse(text) as unknown
}

export async function externalAgentSharedFileUploadResponse(
  request: Request,
  database: AgentHqDatabase,
  principal: UserPrincipalRef | undefined,
  connectionId: string
): Promise<Response> {
  if (!principal) return Response.json({ code: 'unauthenticated' }, { status: 401 })
  if (!UUID.test(connectionId)) return Response.json({ code: 'not_found' }, { status: 404 })
  let body: unknown
  try {
    body = await readJson(request)
  } catch (error) {
    const tooLarge = error instanceof Error && error.message === 'too_large'
    return Response.json(
      { code: tooLarge ? 'file_too_large' : 'invalid_request' },
      {
        status: tooLarge ? 413 : 400,
      }
    )
  }
  if (typeof body !== 'object' || body === null || Array.isArray(body))
    return Response.json({ code: 'invalid_request' }, { status: 400 })
  const record = body as Record<string, unknown>
  const name = typeof record.name === 'string' ? record.name.trim().slice(0, 160) : ''
  const mimeType =
    typeof record.mimeType === 'string' && record.mimeType.trim()
      ? record.mimeType.trim().slice(0, 128)
      : 'application/octet-stream'
  const content = typeof record.contentBase64 === 'string' ? record.contentBase64 : ''
  const bytes = decodeBase64(content)
  if (!name || !bytes) return Response.json({ code: 'invalid_request' }, { status: 400 })
  if (bytes.byteLength > EXTERNAL_AGENT_SHARED_FILE_MAX_BYTES)
    return Response.json({ code: 'file_too_large' }, { status: 413 })
  const token = base64url(crypto.getRandomValues(new Uint8Array(32)))
  const stored = await storeExternalAgentSharedFile(database, principal, connectionId, {
    tokenDigest: await sha256Hex(token),
    name,
    mimeType,
    sizeBytes: bytes.byteLength,
    content,
    now: new Date(),
  })
  if (!stored) return Response.json({ code: 'not_found' }, { status: 404 })
  if (stored === 'limit') return Response.json({ code: 'share_limit' }, { status: 429 })
  const url = new URL(`/api/external-agent-files/${token}`, request.url)
  return Response.json(
    { url: url.toString(), expiresAt: stored.expiresAt.toISOString(), sizeBytes: bytes.byteLength },
    { status: 201 }
  )
}

export async function externalAgentSharedFileDownloadResponse(
  request: Request,
  database: AgentHqDatabase,
  token: string
): Promise<Response> {
  if (!TOKEN.test(token)) return new Response('Not found', { status: 404 })
  const file = await readExternalAgentSharedFile(database, await sha256Hex(token), new Date())
  if (!file) return new Response('Not found', { status: 404 })
  const bytes = decodeBase64(file.content)
  if (!bytes) return new Response('Not found', { status: 404 })
  const safeName = file.name.replace(/["\\\r\n]/g, '_')
  return new Response(bytes.slice(), {
    status: 200,
    headers: {
      'content-type': file.mimeType || 'application/octet-stream',
      'content-disposition': `attachment; filename="${safeName}"`,
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
    },
  })
}
