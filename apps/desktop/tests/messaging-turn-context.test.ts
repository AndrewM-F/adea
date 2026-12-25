// What an outside chat's turn hands the Pi host (docs/specs/local-content.md, "External messaging
// conversations"). Telegram and the host session are stand-ins; the local agent is the real one.
import { afterAll, expect, mock, test } from 'bun:test'

import * as hostSession from '../shell/src/local-agent/host-session'
import { createLocalAgent } from '../shell/src/local-agent/service'
import { openLocalAgentStore } from '../shell/src/local-agent/store'
import { derivePiDeviceIdentity } from '../shell/src/pi-device/identity'
import { deriveLocalPiDevicePairing } from '../shell/src/pi-device/local-pairing'

const HOST_SESSION = '../shell/src/local-agent/host-session'
const original = { ...hostSession }
afterAll(() => void mock.module(HOST_SESSION, () => original))

const SKILL = {
  id: 'skill-one',
  name: 'House style',
  digest: 'd',
  scope: 'global',
  valid: true,
}

test('a chat app turn follows the instructions and skills set for its agent', async () => {
  const seed = Buffer.alloc(32, 7)
  const identity = derivePiDeviceIdentity(seed)
  const pairing = deriveLocalPiDevicePairing(seed, identity)
  const home = pairing.controlPlaneWorkspaceId
  const delivered: { messageRef: string; sealedContext: never }[] = []
  mock.module(HOST_SESSION, () => ({
    ...original,
    openLocalHostSession: async () => ({
      workspaceId: home,
      principalId: pairing.relay.principalId,
      lead: {
        device: async () => ({
          features: { leadIntentConversationSession: true, leadIntentExternalMessaging: true },
        }),
        collectPrepare: async () => null,
        deliverIntent: async (intent: never) => void delivered.push(intent),
        prepare: async () => {
          throw Object.assign(new Error('not in this test'), { code: 'RELAY_UNAVAILABLE' })
        },
      },
    }),
  }))
  let updates: unknown[] = [
    {
      update_id: 1,
      message: {
        message_id: 5,
        date: Math.floor(Date.now() / 1000),
        text: 'Hi',
        chat: { id: 77, type: 'private' },
        from: { id: 77, is_bot: false },
      },
    },
  ]
  const fetchImpl = (async (input: RequestInfo | URL) => {
    const { pathname } = new URL(input instanceof Request ? input.url : input)
    if (pathname.endsWith('/getMe'))
      return Response.json({
        ok: true,
        result: { id: 1, username: 'bot_1', is_bot: true, can_join_groups: false },
      })
    if (pathname.endsWith('/getWebhookInfo'))
      return Response.json({ ok: true, result: { url: '' } })
    await Bun.sleep(5)
    return Response.json({ ok: true, result: updates.splice(0) })
  }) as typeof fetch
  const store = openLocalAgentStore(':memory:')
  const local = createLocalAgent({
    store,
    scope: () => ({ identity, pairing }),
    host: () => ({
      workspaceId: home,
      hostOrigin: 'http://127.0.0.1:1',
      identity,
      pairing,
      ready: () => true,
    }),
    authorizeMessaging: () => true,
    messagingSecrets: {
      get: () => ['1', 'x'.repeat(35)].join(':'),
      set: () => {},
      delete: () => {},
    },
    agentSkills: { inventory: async () => [SKILL], read: async () => 'SKILL BODY' } as never,
    agentModels: async () =>
      ({
        listModelConnections: async () => ({ availability: 'unavailable', connections: [] }),
        getWorkspaceModelDefaults: async () => ({ availability: 'unavailable', defaults: null }),
      }) as never,
    fetchImpl,
  })
  const call = async (method: string, path: string, body?: unknown) =>
    (await local.request({
      method,
      path: `/v1/workspaces/${home}${path}`,
      ...(body ? { body } : {}),
    })) as { status: number; body: any }
  try {
    const agentId = (await call('GET', '/agents/lead')).body.lead.id
    const draft = {
      instructions: 'ANSWER IN FRENCH',
      skillIds: [SKILL.id],
      model: null,
      effort: null,
      runsOn: { kind: 'default' },
    }
    const preview = await call('POST', `/agents/${agentId}/profile/preview`, draft)
    const saved = await call('PUT', `/agents/${agentId}/profile`, {
      expectedRevision: 0,
      draft,
      previewDigest: preview.body.previewDigest,
    })
    expect(saved.status).toBe(200)
    store.insertMessagingBinding({
      id: 'binding-1',
      provider: 'telegram',
      workspaceId: home,
      agentId,
      botId: 1,
      username: 'bot_1',
      chatId: 77,
      senderId: 77,
      read: true,
      post: true,
      pairingDigest: null,
      createdAt: Date.now() - 1_000,
      lastMessageId: 0,
      provedAt: null,
    })
    local.messaging!.start()
    const deadline = Date.now() + 3_000
    while (!delivered.length && Date.now() < deadline) await Bun.sleep(5)
    expect(delivered).toHaveLength(1)
    const [intent] = delivered
    const context = await local.content.openField(
      intent!.messageRef.slice('message:'.length),
      'lead-context',
      intent!.sealedContext
    )
    expect(context).toContain('private external messaging conversation')
    expect(context).toContain('ANSWER IN FRENCH')
    expect(context).toContain('SKILL BODY')
  } finally {
    local.messaging!.close()
  }
})
