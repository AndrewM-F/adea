import { afterEach, describe, expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createSecretsKeychainPort } from '../shell/src/desktop-auth-store'
import {
  claudePlanName,
  createUsageLimitsHost,
  parseClaudeUsage,
  parseCodexRateLimits,
  parseCodexUsage,
  parseCursorUsage,
  parseOpenCodeUsage,
  type UsageLimitsFetch,
} from '../shell/src/usage-limits'

const NOW = Date.parse('2026-11-17T12:00:00Z')
const scratch: string[] = []
const tempDir = () => {
  const dir = mkdtempSync(join(tmpdir(), 'adea-limits-'))
  scratch.push(dir)
  return dir
}
afterEach(() => {
  for (const dir of scratch.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const jwt = (payload: Record<string, unknown>) =>
  `e30.${Buffer.from(JSON.stringify(payload)).toString('base64url')}.sig`

function write(path: string, value: unknown) {
  mkdirSync(join(path, '..'), { recursive: true })
  writeFileSync(path, typeof value === 'string' ? value : JSON.stringify(value))
}

describe('provider replies', () => {
  test('Claude: 5-hour and weekly utilization with reset times', () => {
    expect(
      parseClaudeUsage({
        five_hour: { utilization: 23, resets_at: '2026-11-17T14:00:00Z' },
        seven_day: { utilization: 61.5, resets_at: '2026-11-20T00:00:00Z' },
        seven_day_opus: null,
      })
    ).toEqual([
      {
        id: '5h',
        label: '5-hour',
        usedPercent: 23,
        resetsAt: '2026-11-17T14:00:00.000Z',
      },
      {
        id: 'week',
        label: 'Week',
        usedPercent: 61.5,
        resetsAt: '2026-11-20T00:00:00.000Z',
      },
    ])
  })

  test('ChatGPT: primary and secondary windows named by their length', () => {
    const reading = parseCodexUsage(
      {
        plan_type: 'plus',
        rate_limit: {
          primary_window: {
            used_percent: 40,
            limit_window_seconds: 18_000,
            reset_after_seconds: 600,
          },
          secondary_window: {
            used_percent: 10,
            limit_window_seconds: 604_800,
            reset_at: 1_763_900_000,
          },
        },
      },
      NOW
    )
    expect(reading.plan).toBe('Plus')
    expect(reading.windows.map((window) => [window.label, window.usedPercent])).toEqual([
      ['5-hour', 40],
      ['Week', 10],
    ])
    expect(reading.windows[0]!.resetsAt).toBe(new Date(NOW + 600_000).toISOString())
  })

  test('ChatGPT: rate limits from a Codex session log', () => {
    expect(
      parseCodexRateLimits(
        {
          primary: {
            used_percent: 12,
            window_minutes: 300,
            resets_in_seconds: 60,
          },
        },
        NOW
      )
    ).toEqual([
      {
        id: '5-hour',
        label: '5-hour',
        usedPercent: 12,
        resetsAt: new Date(NOW + 60_000).toISOString(),
      },
    ])
  })

  test('Claude plan names follow the tier Claude Code records', () => {
    expect(claudePlanName('max', 'default_claude_max_20x')).toBe('Max 20x')
    expect(claudePlanName('max', 'default_claude_max_5x')).toBe('Max 5x')
    expect(claudePlanName('pro', 'default_claude_ai')).toBe('Pro')
    expect(claudePlanName('claude_max', undefined)).toBe('Max')
    expect(claudePlanName(null, null)).toBeUndefined()
  })

  test('Cursor: the included plan share of the billing cycle', () => {
    expect(
      parseCursorUsage({
        membershipType: 'pro',
        billingCycleEnd: '2026-12-01T00:00:00.000Z',
        individualUsage: { plan: { used: 1500, limit: 2000 } },
      })
    ).toEqual({
      state: 'ok',
      plan: 'Pro',
      windows: [
        {
          id: 'month',
          label: 'Month',
          usedPercent: 75,
          resetsAt: '2026-12-01T00:00:00.000Z',
        },
      ],
    })
  })

  test('OpenCode Go: rolling, weekly and monthly windows', () => {
    const windows = parseOpenCodeUsage(
      {
        usage: {
          rolling: { percent: 30, resetInSec: 120 },
          weekly: { used: 15, limit: 30 },
          monthly: { percent: 5 },
        },
      },
      NOW
    )
    expect(windows.map((window) => [window.id, window.usedPercent])).toEqual([
      ['5h', 30],
      ['week', 50],
      ['month', 5],
    ])
  })
})

describe('the host', () => {
  function setup(
    options: {
      platform?: NodeJS.Platform
      findCli?: (provider: 'claude' | 'codex') => string | undefined
      runCli?: (argv: readonly string[]) => Promise<number>
    } = {}
  ) {
    const home = tempDir()
    const requests: { url: string; headers: Record<string, string> }[] = []
    const replies = new Map<string, { status: number; body?: unknown }>()
    const fetch: UsageLimitsFetch = async (url, init) => {
      requests.push({ url, headers: init.headers })
      const reply = replies.get(new URL(url).hostname) ?? { status: 500 }
      return { status: reply.status, json: async () => reply.body }
    }
    const keys = new Map<string, string>()
    let keychainReads = 0
    const host = () =>
      createUsageLimitsHost({
        stateDir: join(home, 'data', 'usage'),
        home,
        platform: options.platform ?? 'linux',
        env: {},
        fetch,
        now: () => NOW,
        keys: {
          get: (provider) => keys.get(provider),
          set: (provider, value) => void keys.set(provider, value),
          delete: (provider) => void keys.delete(provider),
        },
        keychainHas: async () => true,
        keychainRead: async () => {
          keychainReads += 1
          return JSON.stringify({
            claudeAiOauth: {
              accessToken: 'tok',
              expiresAt: NOW + 3_600_000,
              subscriptionType: 'max',
            },
          })
        },
        sqliteItem: () => undefined,
        // Hermetic: no real `claude` or `codex` is ever looked up or run.
        findCli: options.findCli ?? (() => undefined),
        runCli: async (argv) => (options.runCli ? options.runCli(argv) : -1),
      })
    return {
      home,
      requests,
      replies,
      keys,
      host,
      keychainReads: () => keychainReads,
    }
  }

  test('nothing signed in: every provider says how to connect, and nothing is requested', async () => {
    const { host, requests } = setup()
    const accounts = await host().read()
    expect(accounts.map((account) => [account.provider, account.state])).toEqual([
      ['claude', 'missing'],
      ['codex', 'missing'],
      ['cursor', 'missing'],
      ['opencode', 'missing'],
    ])
    expect(requests).toHaveLength(0)
  })

  test('a sign-in found here is not read until Connect', async () => {
    const { home, host, requests } = setup()
    write(join(home, '.codex', 'auth.json'), { tokens: { access_token: 'codex-token' } })
    write(join(home, '.local', 'share', 'opencode', 'auth.json'), {
      opencode: { type: 'api', key: 'oc-key' },
    })
    const accounts = await host().read()
    for (const provider of ['codex', 'opencode'] as const)
      expect(accounts.find((account) => account.provider === provider)).toMatchObject({
        detected: true,
        connected: false,
        needsConsent: true,
        state: 'off',
      })
    expect(requests).toHaveLength(0)
  })

  test('Codex and OpenCode sign-ins are read after Connect, with their own credentials', async () => {
    const { home, host, requests, replies } = setup()
    write(join(home, '.codex', 'auth.json'), {
      tokens: { access_token: 'codex-token', account_id: 'acct' },
    })
    write(join(home, '.local', 'share', 'opencode', 'auth.json'), {
      opencode: { type: 'api', key: 'oc-key' },
    })
    replies.set('chatgpt.com', {
      status: 200,
      body: {
        rate_limit: {
          primary_window: { used_percent: 20, limit_window_seconds: 18_000 },
        },
      },
    })
    replies.set('opencode.ai', {
      status: 200,
      body: { usage: { rolling: { percent: 60 } } },
    })
    const limits = host()
    await limits.connect('opencode', true)
    const accounts = await limits.connect('codex', true)
    const codex = accounts.find((account) => account.provider === 'codex')!
    expect(codex).toMatchObject({ connected: true, needsConsent: false, state: 'ok' })
    expect(codex.windows[0]!.usedPercent).toBe(20)
    expect(requests.find((r) => r.url.includes('chatgpt'))!.headers).toMatchObject({
      Authorization: 'Bearer codex-token',
      'ChatGPT-Account-Id': 'acct',
    })
    expect(requests.find((r) => r.url.includes('opencode'))!.headers.Authorization).toBe(
      'Bearer oc-key'
    )
  })

  test('Codex falls back to the newest session log when ChatGPT refuses', async () => {
    const { home, host, replies } = setup()
    write(join(home, '.codex', 'auth.json'), {
      tokens: { access_token: 'old' },
    })
    write(
      join(home, '.codex', 'sessions', '2026', '11', '17', 'rollout.jsonl'),
      [
        JSON.stringify({ type: 'event_msg', payload: { type: 'token_count' } }),
        JSON.stringify({
          type: 'event_msg',
          payload: {
            type: 'token_count',
            rate_limits: {
              primary: {
                used_percent: 33,
                window_minutes: 300,
                resets_in_seconds: 900,
              },
            },
          },
        }),
        '',
      ].join('\n')
    )
    replies.set('chatgpt.com', { status: 401 })
    const codex = (await host().connect('codex', true)).find(
      (account) => account.provider === 'codex'
    )!
    expect(codex.state).toBe('ok')
    expect(codex.message).toBe('From your last Codex session')
    expect(codex.windows[0]!.usedPercent).toBe(33)
  })

  test('Codex reads a large session log from its end, across chunk boundaries', async () => {
    const { home, host, replies } = setup()
    write(join(home, '.codex', 'auth.json'), {
      tokens: { access_token: 'old' },
    })
    const rateLine = JSON.stringify({
      type: 'event_msg',
      // Multi-byte text around the limits, so a chunk cut inside it must not corrupt the line.
      note: 'é'.repeat(200_000),
      payload: {
        type: 'token_count',
        rate_limits: {
          primary: { used_percent: 41, window_minutes: 300, resets_in_seconds: 900 },
        },
      },
    })
    const filler = JSON.stringify({ type: 'event_msg', payload: { type: 'agent_message' } })
    write(
      join(home, '.codex', 'sessions', '2026', '11', '17', 'rollout.jsonl'),
      [filler, rateLine, ...Array.from({ length: 12_000 }, () => filler), ''].join('\n')
    )
    replies.set('chatgpt.com', { status: 401 })
    const codex = (await host().connect('codex', true)).find(
      (account) => account.provider === 'codex'
    )!
    expect(codex.state).toBe('ok')
    expect(codex.windows[0]!.usedPercent).toBe(41)
  })

  test('Claude through the Keychain waits for Connect, then reads it', async () => {
    const { host, replies, keychainReads } = setup({ platform: 'darwin' })
    replies.set('api.anthropic.com', {
      status: 200,
      body: { five_hour: { utilization: 50 }, seven_day: { utilization: 10 } },
    })
    const limits = host()
    const before = (await limits.read()).find((account) => account.provider === 'claude')!
    expect(before).toMatchObject({
      detected: true,
      connected: false,
      needsConsent: true,
      state: 'off',
    })
    expect(keychainReads()).toBe(0)
    const after = (await limits.connect('claude', true)).find((a) => a.provider === 'claude')!
    expect(after).toMatchObject({ connected: true, state: 'ok', plan: 'Max' })
    expect(after.windows.map((window) => window.usedPercent)).toEqual([50, 10])
    expect(keychainReads()).toBe(1)
  })

  test('an expired Claude sign-in offers Renew, which has Claude Code refresh its own token', async () => {
    const runs: string[][] = []
    let home = ''
    const credentials = (expiresAt: number) =>
      write(join(home, '.claude', '.credentials.json'), {
        claudeAiOauth: { accessToken: 'tok', expiresAt, subscriptionType: 'pro' },
      })
    const ctx = setup({
      findCli: (provider) => (provider === 'claude' ? '/bin/claude' : undefined),
      runCli: async (argv) => {
        runs.push([...argv])
        // Claude Code renews the token where it keeps it.
        if (argv[1] === '-p') credentials(NOW + 3_600_000)
        return 0
      },
    })
    home = ctx.home
    ctx.replies.set('api.anthropic.com', { status: 200, body: { five_hour: { utilization: 20 } } })
    credentials(NOW - 1)
    const limits = ctx.host()
    const before = (await limits.connect('claude', true)).find(
      (account) => account.provider === 'claude'
    )!
    expect(before).toMatchObject({ state: 'expired', renew: 'renew', message: 'Sign-in expired' })
    // Codex has no tool on this machine, so it offers no button.
    expect((await limits.read()).find((a) => a.provider === 'codex')!.renew).toBeUndefined()

    const after = (await limits.renew('claude')).find((account) => account.provider === 'claude')!
    expect(after).toMatchObject({ state: 'ok', plan: 'Pro' })
    expect(after.renew).toBeUndefined()
    expect(runs).toEqual([
      ['/bin/claude', '-p', '--model', 'haiku', '--max-turns', '1', 'Reply OK'],
    ])
  })

  test('when Claude Code cannot renew, its browser sign-in opens; Codex signs in with its own', async () => {
    const runs: string[][] = []
    const { home, host } = setup({
      findCli: (provider) => `/bin/${provider}`,
      runCli: async (argv) => {
        runs.push([...argv])
        return 1
      },
    })
    write(join(home, '.claude', '.credentials.json'), {
      claudeAiOauth: { accessToken: 'tok', expiresAt: NOW - 1 },
    })
    const limits = host()
    const missing = (await limits.read()).find((account) => account.provider === 'codex')!
    expect(missing).toMatchObject({ state: 'missing', renew: 'sign_in' })
    await limits.renew('claude')
    await limits.renew('codex')
    expect(runs.map((argv) => argv.slice(0, 3))).toEqual([
      ['/bin/claude', '-p', '--model'],
      ['/bin/claude', 'auth', 'login'],
      ['/bin/codex', 'login'],
    ])
    await expect(limits.renew('cursor')).rejects.toThrow()
  })

  test('a turned-off provider is not read, and results are cached across restarts', async () => {
    const { home, host, requests, replies } = setup()
    write(join(home, '.codex', 'auth.json'), { tokens: { access_token: 't' } })
    replies.set('chatgpt.com', {
      status: 200,
      body: {
        rate_limit: {
          primary_window: { used_percent: 5, limit_window_seconds: 18_000 },
        },
      },
    })
    await host().connect('codex', true)
    expect(requests).toHaveLength(1)
    // A new process answers from the saved reading without asking ChatGPT again.
    const again = await host().read()
    expect(again.find((account) => account.provider === 'codex')!.windows[0]!.usedPercent).toBe(5)
    expect(requests).toHaveLength(1)
    const off = await host().connect('codex', false)
    expect(off.find((account) => account.provider === 'codex')!.state).toBe('off')
    expect(requests).toHaveLength(1)
  })

  test('every OpenCode key is tried; when none is accepted the row says so and takes a new key', async () => {
    const tried: string[] = []
    const accepted = new Set<string>()
    const home = tempDir()
    const host = () =>
      createUsageLimitsHost({
        stateDir: join(home, 'usage'),
        home,
        platform: 'linux',
        env: {},
        now: () => NOW,
        fetch: async (_url, init) => {
          const key = init.headers.Authorization!.replace('Bearer ', '')
          tried.push(key)
          return accepted.has(key)
            ? { status: 200, json: async () => ({ usage: { weekly: { percent: 40 } } }) }
            : { status: 401, json: async () => ({}) }
        },
        findCli: () => undefined,
      })
    write(join(home, '.local', 'share', 'opencode', 'auth.json'), {
      'opencode-go': { type: 'api', key: 'go-key' },
      opencode: { type: 'api', key: 'zen-key' },
    })
    const rejected = (await host().connect('opencode', true)).find(
      (account) => account.provider === 'opencode'
    )!
    expect(rejected).toMatchObject({ state: 'expired', acceptsKey: true })
    expect(rejected.message).toContain('opencode.ai/console')
    expect(tried).toEqual(['go-key', 'zen-key'])

    accepted.add('zen-key')
    tried.length = 0
    rmSync(join(home, 'usage'), { recursive: true, force: true })
    const read = (await host().connect('opencode', true)).find(
      (account) => account.provider === 'opencode'
    )!
    expect(read).toMatchObject({ state: 'ok' })
    expect(read.windows.map((window) => window.usedPercent)).toEqual([40])
    expect(tried).toEqual(['go-key', 'zen-key'])
  })

  test('a pasted OpenCode key is stored in the key store and used', async () => {
    const { host, keys, replies, requests } = setup()
    replies.set('opencode.ai', {
      status: 200,
      body: { usage: { rolling: { percent: 1 } } },
    })
    const accounts = await host().connect('opencode', true, ' pasted ')
    expect(keys.get('opencode')).toBe('pasted')
    expect(accounts.find((account) => account.provider === 'opencode')).toMatchObject({
      hasKey: true,
      source: 'API key',
      state: 'ok',
    })
    expect(requests[0]!.headers.Authorization).toBe('Bearer pasted')
    await host().connect('opencode', true, null)
    expect(keys.has('opencode')).toBe(false)
  })

  test('Cursor builds its session cookie from the app token', async () => {
    const home = tempDir()
    const seen: Record<string, string>[] = []
    const token = jwt({ sub: 'auth0|user_123', exp: NOW / 1000 + 3600 })
    const host = createUsageLimitsHost({
      stateDir: join(home, 'usage'),
      home,
      platform: 'linux',
      env: {},
      now: () => NOW,
      fetch: async (_url, init) => {
        seen.push(init.headers)
        return {
          status: 200,
          json: async () => ({
            individualUsage: { plan: { totalPercentUsed: 12 } },
          }),
        }
      },
      sqliteItem: () => token,
    })
    write(join(home, '.config', 'Cursor', 'User', 'globalStorage', 'state.vscdb'), '')
    const cursor = (await host.connect('cursor', true)).find(
      (account) => account.provider === 'cursor'
    )!
    expect(cursor.windows[0]!.usedPercent).toBe(12)
    expect(seen[0]!.Cookie).toBe(`WorkosCursorSessionToken=user_123%3A%3A${token}`)
  })
})

test('a refused keyring write cannot mark the provider connected', async () => {
  const stateDir = join(tempDir(), 'usage')
  const port = await createSecretsKeychainPort({
    accounts: ['opencode'],
    secrets: {
      get: async () => null,
      set: async () => {
        throw new Error('locked')
      },
      delete: async () => true,
    },
  })
  const host = createUsageLimitsHost({
    stateDir,
    hostSignIns: false,
    keys: {
      get: (key) => port.get(key),
      set: (key, value) => port.set(key, value),
      delete: (key) => port.delete(key),
      flushed: () => port.flushed(),
    },
  })
  await expect(host.connect('opencode', true, 'example-key')).rejects.toThrow(
    /credential store unavailable/
  )
  expect(existsSync(join(stateDir, 'limits.json'))).toBe(false)
})

test('a keyring write that cannot be read back cannot mark the provider connected', async () => {
  const stateDir = join(tempDir(), 'usage')
  const port = await createSecretsKeychainPort({
    accounts: ['opencode'],
    secrets: { get: async () => null, set: async () => {}, delete: async () => true },
  })
  const host = createUsageLimitsHost({
    stateDir,
    hostSignIns: false,
    keys: {
      get: (key) => port.get(key),
      set: (key, value) => port.set(key, value),
      delete: (key) => port.delete(key),
      flushed: () => port.flushed(),
    },
  })
  await expect(host.connect('opencode', true, 'example-key')).rejects.toThrow(
    /credential store unavailable/
  )
  expect(existsSync(join(stateDir, 'limits.json'))).toBe(false)
})
