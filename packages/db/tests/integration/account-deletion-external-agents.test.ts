// Deleting an account also ends its links to agents that live with a provider (adea#387): the
// keys the provider still holds must stop opening anything here.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { randomBytes } from 'node:crypto'

import { deleteAccountForAuthIdentity } from '../../src/account-deletion'
import { createDatabase, type DatabaseConnection } from '../../src/connection'
import {
  createExternalAgentConnection,
  externalAgentLinkForBearer,
  externalAgentReplyTarget,
  issueExternalAgentAuthorizationCode,
  issueExternalAgentOAuthTokens,
  recordExternalAgentDelivery,
  registerExternalAgentOAuthClient,
  rotateExternalAgentRefreshToken,
} from '../../src/external-agents'
import { createUserWithAuthIdentity } from '../../src/identity'

const connectionUrl = process.env.DATABASE_URL
const digest = () => randomBytes(32).toString('hex')

describe.skipIf(!connectionUrl)('account deletion and provider agents', () => {
  let connection: DatabaseConnection
  beforeAll(() => {
    connection = createDatabase(connectionUrl!)
  })
  afterAll(async () => connection.close())

  /** A person with one linked agent that signed in with OAuth and owes one answer. */
  async function linkedPerson() {
    const now = new Date()
    const later = new Date(now.getTime() + 3_600_000)
    const identity = { provider: 'better-auth', subject: `xad-${crypto.randomUUID()}` }
    const principal = await createUserWithAuthIdentity(connection.db, {
      identity,
      profile: { displayName: 'Linked' },
    })
    const key = digest()
    const link = await createExternalAgentConnection(connection.db, principal, {
      provider: 'openai_dot',
      tokenDigest: key,
      recipientKey: randomBytes(32).toString('base64url'),
      label: 'Dot',
    })
    const client = await registerExternalAgentOAuthClient(connection.db, {
      clientId: `xcl_${randomBytes(20).toString('hex')}`,
      clientName: 'Dot',
      redirectUris: ['https://provider.example.test/callback'],
    })
    const access = digest()
    const refresh = digest()
    await issueExternalAgentOAuthTokens(connection.db, {
      connectionId: link.id,
      clientId: client.clientId,
      accessDigest: access,
      accessExpiresAt: later,
      refreshDigest: refresh,
      refreshExpiresAt: later,
    })
    const claim = digest()
    await recordExternalAgentDelivery(connection.db, principal, link.id, {
      deliveryKey: crypto.randomUUID(),
      purpose: 'ping',
      conversationRef: `conv_${digest()}`,
      claimDigest: claim,
      answerDueAt: later,
      claimExpiresAt: later,
    })
    return { access, claim, client, identity, key, later, now, refresh }
  }

  test('no key the provider holds works after the account is gone; another person’s link does', async () => {
    const leaving = await linkedPerson()
    const staying = await linkedPerson()
    for (const person of [leaving, staying])
      expect(
        await externalAgentLinkForBearer(connection.db, person.access, person.now)
      ).toBeDefined()

    await deleteAccountForAuthIdentity(connection.db, leaving.identity)

    // The connection key: signing in again with it, and answering with it, are both refused.
    expect(
      await issueExternalAgentAuthorizationCode(connection.db, {
        connectionTokenDigest: leaving.key,
        clientId: leaving.client.clientId,
        codeDigest: digest(),
        redirectUri: leaving.client.redirectUris[0]!,
        codeChallenge: 'c'.repeat(43),
        expiresAt: leaving.later,
      })
    ).toBeUndefined()
    expect(
      await externalAgentReplyTarget(connection.db, {
        tokenDigest: leaving.key,
        claimDigest: leaving.claim,
        now: leaving.now,
      })
    ).toEqual({ refused: 'connection_revoked' })
    // The OAuth tokens: neither the access token nor a refresh opens the link.
    const refreshed = (person: typeof leaving) =>
      rotateExternalAgentRefreshToken(connection.db, {
        refreshDigest: person.refresh,
        clientId: person.client.clientId,
        now: person.now,
        next: {
          accessDigest: digest(),
          accessExpiresAt: person.later,
          refreshDigest: digest(),
          refreshExpiresAt: person.later,
        },
      })
    expect(
      await externalAgentLinkForBearer(connection.db, leaving.access, leaving.now)
    ).toBeUndefined()
    expect(await refreshed(leaving)).toBeUndefined()

    expect(
      await externalAgentLinkForBearer(connection.db, staying.access, staying.now)
    ).toBeDefined()
    expect(await refreshed(staying)).toBeDefined()
  })
})
