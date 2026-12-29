import type { Page } from '@playwright/test'
import {
  DeviceRelayRequestSchema,
  generateRelayEncryptionKeyPair,
  InMemoryRelayReplayStore,
  openAuthenticatedRelayCommand,
  generateRelaySigningKeyPair,
  relaySigningKeyId,
  signAuthorizedSenderKeyring,
} from '@adea-ai/runtime-gateway-protocol/device-relay'
import {
  generateContentKey,
  importContentKey,
  openContent,
  sealContent,
  wrapContentKey,
} from '@adea-ai/runtime-gateway-protocol/content-key'

type SealedBody = Readonly<{
  workspaceId: string
  messageId: string
  field: string
  ckv: number
  nonce: string
  ciphertext: string
}>

/** The whole answer Adea's auth service gives for a signed-in account, as the auth client reads it. */
const signedInSession = (userId: string) => ({
  user: {
    id: userId,
    name: 'Signed-in person',
    email: 'person@example.test',
    emailVerified: true,
    createdAt: '2026-11-13T00:00:00.000Z',
    updatedAt: '2026-11-13T00:00:00.000Z',
  },
  session: {
    id: 'approved-browser-session',
    userId,
    token: ['fixture', 'session'].join('-'),
    createdAt: '2026-11-13T00:00:00.000Z',
    updatedAt: '2026-11-13T00:00:00.000Z',
    expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
  },
})

/** Signs the page in: the auth service's session, and the account profile the pages read with it. */
export async function signPageIn(page: Page, userId: string) {
  await page.route('**/api/auth/get-session', (route) =>
    route.fulfill({ json: signedInSession(userId) })
  )
  await page.route('**/api/v1/account/profile', (route) =>
    route.fulfill({
      json: {
        profile: { displayName: 'Signed-in person', name: null, photo: null, updatedAt: null },
      },
    })
  )
}

/**
 * Makes the page a browser its workspace's main machine already approved: a session key pinned to
 * a primary device, a keyring that primary signed, and the workspace content key wrapped to the
 * session. The app then seals every body it sends, as it does after a real approval.
 *
 * Call it after the workspace's own mocks, since the routes it adds must answer first. It stores
 * the session on a blank page of the app's origin, then returns to a page already open. `open`
 * reads a body the app sealed, and `seal` makes a body as Adea serves it, one this browser opens.
 */
export async function approveBrowser(
  page: Page,
  input: Readonly<{
    workspaceId: string
    userId: string
    bootstrap: Record<string, unknown>
    primaryDeviceId?: string
    secondaryDevice?: { deviceId: string; displayName: string }
  }>
) {
  const cpWorkspaceId = `cp-${input.workspaceId}`
  const primaryDeviceId = input.primaryDeviceId ?? 'primary-machine'
  const primary = await generateRelaySigningKeyPair('device')
  const primaryEncryption = await generateRelayEncryptionKeyPair()
  const sessionEncryption = await generateRelayEncryptionKeyPair()
  const contentKey = await generateContentKey(1)
  const key = await importContentKey(contentKey.ckv, contentKey.raw)
  const approvedAt = new Date(Date.now() - 60_000).toISOString()

  const opened = page.url()
  // The session's signing key is made in the page, non-extractable, as the app makes its own.
  await page.route('**/__e2e-relay-session', (route) =>
    route.fulfill({ contentType: 'text/html', body: '<!doctype html><title>relay</title>' })
  )
  await page.goto('/__e2e-relay-session')
  const signingPublicKey = await page.evaluate(async () => {
    const pair = (await crypto.subtle.generateKey({ name: 'Ed25519' }, false, [
      'sign',
      'verify',
    ])) as CryptoKeyPair
    ;(window as unknown as { relaySigningKey: CryptoKey }).relaySigningKey = pair.privateKey
    const raw = new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey))
    return btoa(String.fromCharCode(...raw))
      .replaceAll('+', '-')
      .replaceAll('/', '_')
      .replace(/=+$/, '')
  })
  const secondary = input.secondaryDevice
    ? {
        ...input.secondaryDevice,
        signing: await generateRelaySigningKeyPair('device'),
        encryption: await generateRelayEncryptionKeyPair(),
      }
    : undefined
  const keyId = await relaySigningKeyId('session', signingPublicKey)
  const keyring = await signAuthorizedSenderKeyring(
    {
      keyringVersion: 1,
      workspaceId: cpWorkspaceId,
      revision: 1,
      issuedAt: approvedAt,
      primaryDeviceId,
      primarySigningKeyId: primary.keyId,
      entries: [
        {
          senderKeyId: primary.keyId,
          kind: 'device',
          principalId: input.userId,
          deviceId: primaryDeviceId,
          signingPublicKey: primary.publicKey,
          encryptionKeyId: primaryEncryption.keyId,
          encryptionPublicKey: primaryEncryption.publicKey,
          approvedAt,
        },
        ...(secondary
          ? [
              {
                senderKeyId: secondary.signing.keyId,
                kind: 'device' as const,
                principalId: input.userId,
                deviceId: secondary.deviceId,
                signingPublicKey: secondary.signing.publicKey,
                encryptionKeyId: secondary.encryption.keyId,
                encryptionPublicKey: secondary.encryption.publicKey,
                approvedAt,
              },
            ]
          : []),
        {
          senderKeyId: keyId,
          kind: 'session',
          principalId: input.userId,
          signingPublicKey,
          encryptionKeyId: sessionEncryption.keyId,
          encryptionPublicKey: sessionEncryption.publicKey,
          approvedAt,
        },
      ],
    },
    primary
  )
  const wrap = await wrapContentKey({
    contentKey,
    keyring,
    recipientKeyId: keyId,
    primary,
    now: new Date(),
  })
  await page.evaluate(
    async ({ workspaceId, record }) => {
      const privateKey = (window as unknown as { relaySigningKey: CryptoKey }).relaySigningKey
      // The encryption private key is stored only sealed, as the app's session store keeps it.
      const wrappingKey = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, [
        'encrypt',
        'decrypt',
      ])
      const iv = crypto.getRandomValues(new Uint8Array(12))
      const { keyId: encryptionKeyId, publicKey } = record.encryption
      const sealed = new Uint8Array(
        await crypto.subtle.encrypt(
          {
            name: 'AES-GCM',
            iv,
            additionalData: new TextEncoder().encode(
              `adea-relay-session-key:v1\u0000${workspaceId}\u0000${encryptionKeyId}`
            ),
          },
          wrappingKey,
          new TextEncoder().encode(record.encryption.privateKey)
        )
      )
      const database = await new Promise<IDBDatabase>((resolve, reject) => {
        const opening = indexedDB.open('adea-relay-session', 1)
        opening.addEventListener('upgradeneeded', () =>
          opening.result.createObjectStore('sessions')
        )
        opening.addEventListener('success', () => resolve(opening.result))
        opening.addEventListener('error', () => reject(opening.error))
      })
      await new Promise<void>((resolve, reject) => {
        const request = database
          .transaction('sessions', 'readwrite')
          .objectStore('sessions')
          .put(
            {
              ...record,
              key: { ...record.key, privateKey },
              encryption: { keyId: encryptionKeyId, publicKey, iv, sealed },
              wrappingKey,
            },
            workspaceId
          )
        request.addEventListener('success', () => resolve())
        request.addEventListener('error', () => reject(request.error))
      })
      database.close()
    },
    {
      workspaceId: input.workspaceId,
      record: {
        key: { keyId, publicKey: signingPublicKey },
        encryption: sessionEncryption,
        primary: {
          workspaceId: cpWorkspaceId,
          primaryDeviceId,
          keyId: primary.keyId,
          publicKey: primary.publicKey,
          revision: 1,
        },
      },
    }
  )

  // The app connects the machine once it knows who is signed in.
  await page.route('**/api/workspaces/bootstrap', (route) =>
    route.fulfill({ contentType: 'application/json', json: input.bootstrap })
  )
  const workspace = `**/api/v1/workspaces/${input.workspaceId}`
  await page.route(`${workspace}/relay/keyring`, (route) =>
    route.fulfill({ contentType: 'application/json', json: { keyring } })
  )
  // A write that names something first asks whether this workspace seals its names.
  await page.route(`${workspace}/relay/keyring?approvers=1`, (route) =>
    route.fulfill({
      contentType: 'application/json',
      json: { keyring, approvers: [], sealedNames: false },
    })
  )
  await page.route(`${workspace}/relay/content-keys/*`, (route) =>
    route.fulfill({ contentType: 'application/json', json: { wraps: [wrap] } })
  )
  // Connecting asks whether this member may manage the workspace's connections.
  await page.route(`${workspace}/members`, (route) =>
    route.request().method() === 'GET'
      ? route.fulfill({
          contentType: 'application/json',
          json: { members: [{ userId: input.userId, displayName: 'Owner', role: 'owner' }] },
        })
      : route.fallback()
  )
  await page.route(`${workspace}/runtime-nodes`, (route) =>
    route.fulfill({
      contentType: 'application/json',
      json: {
        nodes: [
          {
            id: 'runtime-node-primary',
            controlPlaneRuntimeNodeRefId: primaryDeviceId,
            kind: 'local_device',
            displayName: 'Main machine',
            health: 'healthy',
            pairingState: 'paired',
            lastProofAt: approvedAt,
            lastSeenAt: approvedAt,
            platform: 'darwin',
            softwareVersion: '1.0.0',
          },
          ...(secondary
            ? [
                {
                  id: 'runtime-node-secondary',
                  controlPlaneRuntimeNodeRefId: secondary.deviceId,
                  kind: 'local_device',
                  displayName: secondary.displayName,
                  health: 'healthy',
                  pairingState: 'paired',
                  lastProofAt: approvedAt,
                  lastSeenAt: approvedAt,
                  platform: 'linux',
                  softwareVersion: '1.0.0',
                },
              ]
            : []),
        ],
      },
    })
  )
  if (opened !== 'about:blank') await page.goto(opened)
  const replay = new InMemoryRelayReplayStore()
  return {
    /** Opens a fixture device's command so the browser test can identify a typed turn. */
    async openDeviceCommand(deviceId: string, envelope: unknown) {
      const recipient =
        deviceId === primaryDeviceId
          ? primaryEncryption
          : secondary?.deviceId === deviceId
            ? secondary.encryption
            : undefined
      if (!recipient) throw new Error(`Unknown fixture device: ${deviceId}`)
      const openedCommand = await openAuthenticatedRelayCommand({
        envelope,
        recipient,
        deviceId,
        workspaceId: cpWorkspaceId,
        keyring,
        replay,
        now: new Date(),
      })
      return DeviceRelayRequestSchema.parse(
        JSON.parse(new TextDecoder().decode(openedCommand.plaintext))
      )
    },
    /** The text of a body the app sealed with the workspace content key. */
    open(sealed: SealedBody): Promise<string> {
      const { ckv, nonce, ciphertext, ...binding } = sealed
      return openContent(key, binding, { ckv, nonce, ciphertext })
    },
    /** A body sealed with the workspace content key for the message it belongs to. */
    async seal(
      messageId: string,
      text: string,
      field: 'body' | 'prompt' = 'body'
    ): Promise<SealedBody> {
      const binding = { workspaceId: cpWorkspaceId, messageId, field }
      return { ...binding, ...(await sealContent(key, binding, text)) }
    },
  }
}
