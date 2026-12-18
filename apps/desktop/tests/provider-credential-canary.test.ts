// Canary credentials (adea#403): a provider token planted in a profile's sign-in, echoed back in a
// provider's error, and named in a harness's failure never reaches what leaves the host's
// credential stores: the renderer's rows, the usage rows another machine reads
// (`peer.usage.limits`), the session event log the relay streams, the host's own state files, or a
// log line.
import { afterEach, describe, expect, test } from 'bun:test'
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import type { HarnessRun } from '../../../packages/types/src/dev-runtime'
import { createAcpEventProducer } from '../shell/src/dev-runtime/harness/acp-event-producer'
import { createSessionEventLog } from '../shell/src/dev-runtime/harness/events'
import { createLimitRecoveryHost } from '../shell/src/dev-runtime/harness/limit-recovery-host'
import { providerFailure } from '../shell/src/dev-runtime/harness/provider-failure'
import { createProviderProfiles } from '../shell/src/provider-profiles'
import { createPeerDevRuntimeHost } from '../shell/src/dev-runtime/peer/peer-host'
import { createPeerUsageSnapshots, createUsageLimitsHost } from '../shell/src/usage-limits'
import { peerUsageSnapshot } from '../../../packages/types/src/peer-usage-limits'

// Built by concatenation so no secret scanner mistakes the fixture for a real token.
const CANARY = ['canary', 'provider', 'secret', '403'].join('-')
const NOW = Date.parse('2026-12-18T10:00:00.000Z')

const scratch: string[] = []
afterEach(() => {
  for (const dir of scratch.splice(0)) rmSync(dir, { recursive: true, force: true })
})
const tempDir = (prefix: string) => {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  scratch.push(dir)
  return dir
}
const write = (path: string, value: unknown) => {
  mkdirSync(join(path, '..'), { recursive: true })
  writeFileSync(path, JSON.stringify(value))
}

/** Every file under `dir`, except the sign-in files the canary was planted in. */
function filesUnder(dir: string, skip: ReadonlySet<string>): string[] {
  const found: string[] = []
  for (const name of readdirSync(dir)) {
    const path = join(dir, name)
    if (skip.has(path)) continue
    if (statSync(path).isDirectory()) found.push(...filesUnder(path, skip))
    else found.push(path)
  }
  return found
}

describe('provider credential canaries (adea#403)', () => {
  test('usage rows, profile views and usage state never carry a profile token, even one a provider echoes', async () => {
    const home = tempDir('adea-canary-usage-')
    const root = join(home, 'provider-profiles')
    const lines: string[] = []
    const profiles = createProviderProfiles({
      root,
      platform: 'linux',
      now: () => NOW,
      findCli: () => '/bin/claude',
      runCli: async (_argv, env) => {
        const claudeHome = env.CLAUDE_CONFIG_DIR
        if (!claudeHome) return 0
        write(join(claudeHome, '.credentials.json'), {
          claudeAiOauth: { accessToken: CANARY, expiresAt: NOW + 3_600_000 },
        })
        write(join(claudeHome, '.claude.json'), { oauthAccount: { accountUuid: 'user-b' } })
        return 0
      },
    })
    const profile = await profiles.add({ family: 'claude-code', label: 'Work' })
    await profiles.signIn(profile.id)
    const profileHome = profiles.homeOf(profile.id)
    const usage = createUsageLimitsHost({
      stateDir: join(home, 'usage'),
      home,
      platform: 'linux',
      env: {},
      now: () => NOW,
      profiles: () => profiles.sources(),
      // The provider refuses and quotes the token back in its error.
      fetch: async (_url, init) => {
        lines.push(`fetch with ${Object.keys(init.headers).join(',')}`)
        return {
          status: 401,
          json: async () => ({
            error: { message: `invalid token ${init.headers.Authorization ?? ''}` },
          }),
        }
      },
    })
    const rows = await usage.read({ refresh: true })
    const views = await profiles.list()
    const env = await profiles.launchEnv(profile.id, 'claude-code')
    // What the person's other machine is sent for the same rows, through the paired machine's host.
    const peer = createPeerDevRuntimeHost({
      scope: { accountId: 'a', workspaceId: 'w', runtimeNodeId: 'n' },
      dispatch: async () => {
        throw new Error('not a Dev operation')
      },
      label: () => 'Studio',
      usageLimits: createPeerUsageSnapshots(
        (options) => usage.read(options),
        () => NOW
      ),
    })
    const shared = await peer(
      { v: 1, operation: 'peer.usage.limits', body: {} },
      { peerId: 'key:laptop', peerLabel: 'Laptop', access: 'view' }
    )

    // The profile's token was really sent, and refused.
    expect(lines.length).toBeGreaterThan(0)
    expect(rows.find((row) => row.profileId === profile.id)?.state).not.toBe('ok')
    expect(JSON.stringify(rows)).not.toContain(CANARY)
    expect(shared.status).toBe(200)
    expect(JSON.stringify(shared.body)).not.toContain(CANARY)
    expect(JSON.stringify(views)).not.toContain(CANARY)
    expect(JSON.stringify(env)).not.toContain(CANARY)
    expect(lines.join('\n')).not.toContain(CANARY)
    // The only files that hold it are the tool's own sign-in files in the profile's home.
    const signIn = new Set([join(profileHome, '.credentials.json')])
    for (const file of filesUnder(home, signIn))
      expect({ file, holds: readFileSync(file, 'utf8').includes(CANARY) }).toEqual({
        file,
        holds: false,
      })
  })

  test('a row that held a token anywhere outside the listed fields sends none to another machine', () => {
    const planted = {
      provider: 'codex',
      kind: 'subscription',
      family: 'openai',
      label: 'Codex',
      source: `Codex sign-in ${CANARY}`,
      detected: true,
      connected: true,
      needsConsent: false,
      acceptsKey: true,
      hasKey: true,
      state: 'error',
      stale: true,
      message: `401: invalid token ${CANARY}`,
      windows: [
        { id: 'week', label: 'Week', usedPercent: 10, token: CANARY },
        { id: 'bad', label: `Week ${CANARY}\n`, usedPercent: 10 },
      ],
      balance: { remaining: 4, currency: 'USD', apiKey: CANARY },
      fetchedAt: '2026-12-18T09:00:00.000Z',
      profileId: CANARY,
      identity: 'unverified',
      // A key without a verified identity is dropped, whatever it holds.
      accountKey: CANARY,
      accessToken: CANARY,
      renew: 'renew',
    }
    const snapshot = peerUsageSnapshot([planted], new Date(NOW))
    expect(snapshot.accounts).toHaveLength(1)
    expect(snapshot.accounts[0]?.windows).toHaveLength(1)
    expect(JSON.stringify(snapshot)).not.toContain(CANARY)
  })

  test('a limit failure that quotes a token reaches neither the event log nor limit recovery', async () => {
    const dataDir = tempDir('adea-canary-limit-')
    const scope = { accountId: 'a', workspaceId: 'w', runtimeNodeId: 'n' }
    const events = createSessionEventLog({ dataDir, scope })
    const producer = createAcpEventProducer({
      events,
      session: { id: 'session-1', generation: 1 },
      harnessRunId: 'run-1',
    })
    const turn = {
      sessionUpdate: 'prompt_response',
      stopReason: 'error',
      errorMessage: `429 from https://api.example.test/v1?key=${CANARY} with Authorization: Bearer ${CANARY}`,
      failure: providerFailure({
        class: 'usage_limit',
        resetAt: '2026-12-18T15:00:00.000Z',
        scope: 'account',
        providerCode: 'rate_limit_error',
      }),
    }
    producer.observe(turn)
    const lines: string[] = []
    const sent: string[] = []
    const run = {
      id: 'run-1',
      scope,
      runtimeSessionId: 'session-1',
      installationId: 'claude',
      agentProfile: { id: 'default', version: 1 },
      providerProfileId: 'work',
      state: 'awaiting_input',
      generation: 1,
      version: 2,
    } as unknown as HarnessRun
    let clock = NOW
    const host = createLimitRecoveryHost({
      dataDir,
      now: () => clock,
      run: () => run,
      activeRunId: () => 'run-1',
      autoResume: () => true,
      profileState: async () => 'signed_in',
      online: async () => true,
      pendingRequest: () => false,
      send: async (request) => {
        sent.push(JSON.stringify(request))
        return 'sent'
      },
      log: (line) => lines.push(line),
      timer: false,
    })
    host.observeTurnEnd(run, turn)
    await host.tick()
    clock = Date.parse('2026-12-18T15:00:01.000Z')
    await host.tick()

    expect(sent).toHaveLength(1)
    const result = events.events().find((event) => event.kind === 'turn.result')!
    expect(result.payload).toMatchObject({ isError: true, failure: { class: 'usage_limit' } })
    expect(JSON.stringify(events.events())).not.toContain(CANARY)
    expect(JSON.stringify(host.records())).not.toContain(CANARY)
    expect(sent.join('\n')).not.toContain(CANARY)
    expect(lines.length).toBeGreaterThan(0)
    expect(lines.join('\n')).not.toContain(CANARY)
    for (const file of filesUnder(dataDir, new Set()))
      expect({ file, holds: readFileSync(file, 'utf8').includes(CANARY) }).toEqual({
        file,
        holds: false,
      })
  })
})
