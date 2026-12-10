import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { request as httpsRequest } from 'node:https'
import type { ClientRequest, IncomingMessage } from 'node:http'
import type { Socket } from 'node:net'
import { setTimeout as delay } from 'node:timers/promises'

/** The fields of the guest APIs this fixture reads. */
export interface GuestApiBody {
  readonly activeWorkspace?: { readonly id?: string }
  readonly project?: { readonly id?: string }
  readonly channel?: { readonly id?: string }
  readonly id?: string
  readonly message?: { readonly id?: string }
}

/** A `data:` frame the workspace event stream sent, as far as this fixture reads it. */
interface StreamEvent {
  readonly eventType?: unknown
  readonly payload?: { readonly messageId?: unknown }
}

/** What the fixture observed in the database just before it disconnected the stream. */
export interface DatabaseCheckpoint {
  readonly offset: number
  readonly streamBackendPid: string
}

export interface DisconnectStreamOptions {
  readonly baseURL: string
  readonly certificate: string | Buffer
  readonly active: boolean
  readonly label: string
  readonly beforeDisconnect: () => Promise<DatabaseCheckpoint>
}

export interface StreamDisconnectReceipt {
  readonly disconnectedAt: number
  readonly socketClosedAt: number
  readonly bytes: number
  readonly mutationEventIds: readonly string[]
}

export interface StreamDisconnectResult {
  readonly disconnectedAt: number
  readonly socketClosedAt: number
  readonly bytes: number
  readonly mutationEventIds: readonly string[]
  readonly databaseCheckpoint: DatabaseCheckpoint
  readonly receipt: StreamDisconnectReceipt
  readonly checkHealthyRequest: () => Promise<{
    readonly status: number | undefined
    readonly workspaceId: string | undefined
  }>
}

/**
 * A chat body sealed as a session sends it. Adea takes no plain text and stores the seal unopened,
 * so the fixture's ciphertext is the text's bytes.
 */
function sealedBody(text: string) {
  const messageId = randomUUID()
  return {
    messageId,
    bodySealed: {
      workspaceId: 'cp-workspace',
      messageId,
      field: 'body',
      ckv: 1,
      nonce: 'AAAAAAAAAAAAAAAA',
      ciphertext: Buffer.from(text).toString('base64url'),
    },
  }
}

/** Exercise real guest APIs; only this run's loopback TLS certificate is trusted. */
export async function disconnectStream({
  baseURL,
  certificate,
  active,
  label,
  beforeDisconnect,
}: DisconnectStreamOptions): Promise<StreamDisconnectResult> {
  assert.equal(new URL(baseURL).hostname, '127.0.0.1')
  const cookies = new Map<string, string>()
  const request = (path: string, body?: unknown) =>
    new Promise<{ status: number | undefined; body: GuestApiBody }>((resolve, reject) => {
      const data = JSON.stringify(body ?? {})
      const req = httpsRequest(
        new URL(path, baseURL),
        {
          method: 'POST',
          ca: certificate,
          agent: false,
          headers: {
            cookie: cookieHeader(),
            origin: baseURL,
            'content-type': 'application/json',
            'idempotency-key': crypto.randomUUID(),
          },
        },
        (res) => {
          for (const cookie of res.headers['set-cookie'] ?? []) {
            const pair = cookie.split(';')[0]
            const at = pair.indexOf('=')
            cookies.set(pair.slice(0, at), pair.slice(at + 1))
          }
          let text = ''
          res.on('data', (chunk) => {
            text += chunk
          })
          res.once('end', () => {
            try {
              resolve({ status: res.statusCode, body: JSON.parse(text) as GuestApiBody })
            } catch (error) {
              reject(error)
            }
          })
          res.once('error', reject)
        }
      )
      req.setTimeout(15_000, () => req.destroy(new Error('Local API timeout')))
      req.once('error', reject)
      req.end(data)
    })
  const cookieHeader = (): string =>
    [...cookies].map(([key, value]) => `${key}=${value}`).join('; ')
  const bootstrap = await request('/api/workspaces/bootstrap')
  assert.equal(bootstrap.status, 200)
  const workspaceId = bootstrap.body.activeWorkspace!.id
  const project = await request(`/api/v1/workspaces/${workspaceId}/projects`, {
    name: 'Disconnect regression',
    iconKey: 'folder',
  })
  assert.equal(project.status, 201)
  const channel = await request(`/api/v1/workspaces/${workspaceId}/channels`, {
    kind: 'project',
    title: 'Local regression',
    projectId: project.body.project!.id,
  })
  assert.equal(channel.status, 201)
  const channelId = channel.body.channel?.id ?? channel.body.id
  assert(channelId)
  // The stream promise below assigns these before any assertion reads them; the original
  // script relied on that ordering, and a definite-assignment assertion keeps it unchanged.
  let response!: IncomingMessage
  let streamRequest!: ClientRequest
  let streamSocket!: Socket
  let bytes = 0
  let streamError: Error | undefined
  let streamText = ''
  const mutationEventIds: string[] = []
  const receivedMutationEvent = (messageId: string): boolean =>
    streamText.split(/\r?\n\r?\n/).some((frame) => {
      if (!frame.split(/\r?\n/).includes('event: workspace.event')) return false
      const data = frame
        .split(/\r?\n/)
        .find((line) => line.startsWith('data: '))
        ?.slice(6)
      if (!data) return false
      try {
        const event = JSON.parse(data) as StreamEvent
        return event.eventType === 'message.created' && event.payload?.messageId === messageId
      } catch {
        return false
      }
    })
  try {
    await new Promise<void>((resolve, reject) => {
      streamRequest = httpsRequest(
        new URL(`/api/v1/workspaces/${workspaceId}/events`, baseURL),
        {
          ca: certificate,
          agent: false,
          headers: { cookie: cookieHeader(), 'x-disconnect-case': label },
        },
        (res) => {
          response = res
          res.on('data', (chunk) => {
            bytes += chunk.length
            streamText += chunk.toString('utf8')
          })
          res.on('error', (error) => {
            streamError = error
          })
          if (res.statusCode !== 200) reject(new Error(`Stream status ${res.statusCode}`))
          else resolve()
        }
      )
      streamRequest.once('socket', (socket) => {
        streamSocket = socket
      })
      streamRequest.setTimeout(15_000, () =>
        streamRequest.destroy(new Error('Local stream timeout'))
      )
      streamRequest.on('error', reject)
      streamRequest.end()
    })
    // Four real mutations keep the active case at its normal delivery cadence.
    for (let index = 0; index < 4; index += 1) {
      await delay(2_000)
      if (active) {
        const message = await request(
          `/api/v1/workspaces/${workspaceId}/channels/${channelId}/messages`,
          sealedBody(`Synthetic disconnect message ${index}`)
        )
        assert([200, 201].includes(message.status ?? 0))
        const messageId = message.body?.message?.id
        assert.equal(typeof messageId, 'string', 'The synthetic message must have an ID')
        const eventDeadline = Date.now() + 10_000
        while (!receivedMutationEvent(messageId!) && Date.now() < eventDeadline) await delay(50)
        assert(
          receivedMutationEvent(messageId!),
          `The stream must deliver the message.created event for ${messageId}`
        )
        mutationEventIds.push(messageId!)
      }
    }
    assert(bytes > 0, 'The client must consume a real stream before disconnecting')
    assert.equal(streamError, undefined)
    const databaseCheckpoint = await beforeDisconnect()
    assert.equal(streamSocket.destroyed, false, 'Stream ended before the test disconnected it')
    const closed = new Promise<void>((resolve) => streamSocket.once('close', resolve))
    const disconnectedAt = Date.now()
    response.destroy()
    streamRequest.destroy()
    streamSocket.destroy()
    await closed
    const socketClosedAt = Date.now()
    return {
      disconnectedAt,
      socketClosedAt,
      bytes,
      mutationEventIds,
      databaseCheckpoint,
      receipt: { disconnectedAt, socketClosedAt, bytes, mutationEventIds },
      checkHealthyRequest: async () => {
        const fresh = await request('/api/workspaces/bootstrap')
        assert.equal(fresh.status, 200, 'A fresh API request must succeed after the quiet windows')
        assert.equal(
          fresh.body?.activeWorkspace?.id,
          workspaceId,
          'The healthy API response must belong to the same synthetic workspace'
        )
        return { status: fresh.status, workspaceId: fresh.body.activeWorkspace!.id }
      },
    }
  } finally {
    response?.destroy()
    streamRequest?.destroy()
    streamSocket?.destroy()
  }
}
