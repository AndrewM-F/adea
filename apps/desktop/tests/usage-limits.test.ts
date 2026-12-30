import { afterEach, describe, expect, spyOn, test } from 'bun:test'
import * as fs from 'node:fs'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { until } from '../../../packages/dev-view/tests/until'
import { whileUnreadable } from './fs-faults'
import { createSecretsKeychainPort } from '../shell/src/desktop-auth-store'
import {
  claudePlanName,
  findGrokCli,
  createUsageLimitsHost,
  parseAntigravityUsage,
  parseClaudeUsage,
  parseCodexRateLimits,
  parseCodexUsage,
  parseGrokUsage,
  parseDeepSeekBalance,
  parseKiloBalance,
  parseMiniMaxUsage,
  parseMoonshotBalance,
  parseOpenCodeUsage,
  parseOpenRouterCredits,
  parseOpenRouterKey,
  runProviderCli,
  type UsageLimitsFetch,
  type UsageLimitsInput,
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
        kind: 'session',
        windowSeconds: 18_000,
      },
      {
        id: 'week',
        label: 'Week',
        usedPercent: 61.5,
        resetsAt: '2026-11-20T00:00:00.000Z',
        kind: 'weekly',
        windowSeconds: 604_800,
      },
    ])
  })

  test('Claude: the Opus and Sonnet weeks meter their model family alone (#420)', () => {
    expect(
      parseClaudeUsage({
        seven_day_opus: { utilization: 100, resets_at: '2026-11-20T00:00:00Z' },
        seven_day_sonnet: { utilization: 4 },
      })
    ).toEqual([
      {
        id: 'week-opus',
        label: 'Opus week',
        usedPercent: 100,
        resetsAt: '2026-11-20T00:00:00.000Z',
        kind: 'weekly',
        windowSeconds: 604_800,
        modelFamily: 'opus',
      },
      {
        id: 'week-sonnet',
        label: 'Sonnet week',
        usedPercent: 4,
        kind: 'weekly',
        windowSeconds: 604_800,
        modelFamily: 'sonnet',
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
    expect(reading.windows.map((window) => [window.kind, window.windowSeconds])).toEqual([
      ['session', 18_000],
      ['weekly', 604_800],
    ])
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
        kind: 'session',
        windowSeconds: 18_000,
      },
    ])
  })

  test("ChatGPT: a session log line for one model's separate limit is not the plan's", () => {
    const primary = { used_percent: 3, window_minutes: 300 }
    // Codex logs one snapshot per response, the last `limit_id` it was sent.
    expect(parseCodexRateLimits({ limit_id: 'codex_bengalfox', primary }, NOW)).toEqual([])
    expect(parseCodexRateLimits({ limit_id: 'codex', primary }, NOW)).toHaveLength(1)
    expect(parseCodexRateLimits({ limit_id: null, primary }, NOW)).toHaveLength(1)
  })

  test('Claude plan names follow the tier Claude Code records', () => {
    expect(claudePlanName('max', 'default_claude_max_20x')).toBe('Max 20x')
    expect(claudePlanName('max', 'default_claude_max_5x')).toBe('Max 5x')
    expect(claudePlanName('pro', 'default_claude_ai')).toBe('Pro')
    expect(claudePlanName('claude_max', undefined)).toBe('Max')
    expect(claudePlanName(null, null)).toBeUndefined()
  })

  test("Grok Build: the plan's one limit, by the week or the month", () => {
    const reply = {
      status: 'ok',
      plan: 'Pro',
      period: 'weekly',
      usedPercent: 42.5,
      resetsAt: '2026-11-20T00:00:00Z',
      payAsYouGo: { mode: 'disabled' },
      partialFailure: null,
    }
    const resetsAt = '2026-11-20T00:00:00.000Z'
    expect(parseGrokUsage(reply)).toEqual({
      state: 'ok',
      plan: 'Pro',
      windows: [{ id: 'week', label: 'Week', kind: 'weekly', usedPercent: 42.5, resetsAt }],
    })
    expect(parseGrokUsage({ ...reply, period: 'monthly' }).windows).toEqual([
      { id: 'month', label: 'Month', kind: 'monthly', usedPercent: 42.5, resetsAt },
    ])
  })

  test('Grok Build: a figure it does not know is never shown as unused', () => {
    const unknown = { status: 'ok', plan: 'Pro', period: null, usedPercent: null, resetsAt: null }
    expect(parseGrokUsage({ ...unknown, partialFailure: null })).toEqual({
      state: 'ok',
      plan: 'Pro',
      windows: [],
    })
    expect(parseGrokUsage({ ...unknown, partialFailure: 'plan usage' })).toMatchObject({
      state: 'error',
      message: 'Could not read Grok Build usage',
      windows: [],
    })
    expect(parseGrokUsage({ status: 'managedByTeam' })).toEqual({
      state: 'ok',
      message: 'Your team manages these limits',
      windows: [],
    })
    expect(parseGrokUsage({ status: 'noBillingData' })).toEqual({ state: 'ok', windows: [] })
    for (const reply of [undefined, [], {}, { status: 'later' }])
      expect(parseGrokUsage(reply).state).toBe('error')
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
      runCli?: UsageLimitsInput['runCli']
      signedIn?: UsageLimitsInput['signedIn']
      now?: () => number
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
        now: options.now ?? (() => NOW),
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
        // Hermetic: no real `claude` or `codex` is ever looked up or run.
        findCli: options.findCli ?? (() => undefined),
        runCli: async (...args) => (options.runCli ? options.runCli(...args) : -1),
        signedIn: options.signedIn,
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

  test('a choice is refused, not saved over the others, while they cannot be read', async () => {
    const { home, host } = setup()
    const path = join(home, 'data', 'usage', 'limits.json')
    await host().connect('codex', false)
    await host().connect('claude', false)
    const saved = readFileSync(path, 'utf8')
    await whileUnreadable(path, () => expect(host().connect('grok', true)).rejects.toThrow('EIO'))
    expect(readFileSync(path, 'utf8')).toBe(saved)
  })

  test('a choice that could not be saved is reported', async () => {
    const { home, host } = setup()
    mkdirSync(join(home, 'data'), { recursive: true })
    writeFileSync(join(home, 'data', 'usage'), 'a file where the folder goes')
    await expect(host().connect('codex', false)).rejects.toThrow()
  })

  test('nothing signed in: every provider says how to connect, and nothing is requested', async () => {
    const { host, requests } = setup()
    const accounts = await host().read()
    expect(accounts.map((account) => [account.provider, account.state])).toEqual([
      ['claude', 'missing'],
      ['codex', 'missing'],
      ['antigravity', 'missing'],
      ['grok', 'missing'],
      ['opencode', 'missing'],
      ['minimax', 'missing'],
      ['deepseek', 'missing'],
      ['openrouter', 'missing'],
      ['moonshot', 'missing'],
      ['kilo', 'missing'],
    ])
    expect(requests).toHaveLength(0)
  })

  test('a key found here is not read until Connect', async () => {
    const { home, host, requests } = setup()
    write(join(home, '.local', 'share', 'opencode', 'auth.json'), {
      opencode: { type: 'api', key: 'oc-key' },
    })
    const accounts = await host().read()
    expect(accounts.find((account) => account.provider === 'opencode')).toMatchObject({
      detected: true,
      connected: false,
      needsConsent: true,
      state: 'off',
    })
    expect(requests).toHaveLength(0)
  })

  test('Codex and Claude Code sign-in files are read with no Connect, and turning one off is kept', async () => {
    const { home, host, requests, replies } = setup()
    write(join(home, '.codex', 'auth.json'), { tokens: { access_token: 'codex-token' } })
    write(join(home, '.claude', '.credentials.json'), {
      claudeAiOauth: { accessToken: 'claude-token', expiresAt: NOW + 3_600_000 },
    })
    replies.set('chatgpt.com', {
      status: 200,
      body: { rate_limit: { primary_window: { used_percent: 20, limit_window_seconds: 18_000 } } },
    })
    replies.set('api.anthropic.com', { status: 200, body: { five_hour: { utilization: 30 } } })
    const accounts = await host().read()
    for (const provider of ['claude', 'codex'] as const)
      expect(accounts.find((account) => account.provider === provider)).toMatchObject({
        detected: true,
        connected: true,
        needsConsent: false,
        state: 'ok',
      })
    expect(requests.map((request) => new URL(request.url).hostname).toSorted()).toEqual([
      'api.anthropic.com',
      'api.anthropic.com',
      'chatgpt.com',
    ])
    // Off is the person's choice, and a restart keeps it.
    await host().connect('codex', false)
    const restarted = await host().read()
    expect(restarted.find((account) => account.provider === 'codex')).toMatchObject({
      connected: false,
      state: 'off',
    })
  })

  test('an isolated profile reads no sign-in file, even with no Connect', async () => {
    const home = tempDir()
    write(join(home, '.codex', 'auth.json'), { tokens: { access_token: 'codex-token' } })
    const requests: string[] = []
    const host = createUsageLimitsHost({
      stateDir: join(home, 'usage'),
      hostSignIns: false,
      home,
      platform: 'linux',
      env: {},
      now: () => NOW,
      fetch: async (url) => {
        requests.push(url)
        return { status: 500, json: async () => ({}) }
      },
    })
    const codex = (await host.read()).find((account) => account.provider === 'codex')!
    expect(codex).toMatchObject({ detected: false, connected: false, state: 'missing' })
    expect(requests).toHaveLength(0)
  })

  test('the Keychain Connect is remembered across restarts', async () => {
    const { host, replies, keychainReads } = setup({ platform: 'darwin' })
    replies.set('api.anthropic.com', { status: 200, body: { five_hour: { utilization: 50 } } })
    await host().connect('claude', true)
    // A new process (a restart or an update) reads it again without asking.
    const claude = (await host().read()).find((account) => account.provider === 'claude')!
    expect(claude).toMatchObject({ connected: true, needsConsent: false, state: 'ok' })
    expect(keychainReads()).toBe(1)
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

  test('an old Codex session log never replaces a newer live ChatGPT reading', async () => {
    let at = NOW
    const ctx = setup({ now: () => at })
    write(join(ctx.home, '.codex', 'auth.json'), { tokens: { access_token: 't' } })
    const logLine = (time: number, used: number) =>
      write(
        join(ctx.home, '.codex', 'sessions', '2026', '11', '17', 'rollout.jsonl'),
        JSON.stringify({
          timestamp: new Date(time).toISOString(),
          type: 'event_msg',
          payload: {
            type: 'token_count',
            rate_limits: {
              limit_id: 'codex',
              primary: {
                used_percent: used,
                window_minutes: 10_080,
                resets_at: Math.round((NOW + 3 * 86_400_000) / 1000),
              },
            },
          },
        }) + '\n'
      )
    // Codex logged the week at 99% before the limit was reset; ChatGPT now says 52%.
    logLine(NOW - 3_600_000, 99)
    ctx.replies.set('chatgpt.com', {
      status: 200,
      body: {
        plan_type: 'prolite',
        rate_limit: { primary_window: { used_percent: 52, limit_window_seconds: 604_800 } },
      },
    })
    const limits = ctx.host()
    const live = (await limits.read()).find((a) => a.provider === 'codex')!
    expect(live.windows.map((w) => [w.label, w.usedPercent])).toEqual([['Week', 52]])

    // ChatGPT stops answering: the live 52% stays (marked old), not the log's 99%.
    at = NOW + 10 * 60_000
    ctx.replies.set('chatgpt.com', { status: 503 })
    const failing = (await limits.read({ refresh: true })).find((a) => a.provider === 'codex')!
    expect(failing).toMatchObject({
      state: 'error',
      stale: true,
      fetchedAt: new Date(NOW).toISOString(),
    })
    expect(failing.windows.map((w) => w.usedPercent)).toEqual([52])

    // A Codex session after the live read is newer: its figures show, dated by its line.
    logLine(NOW + 5 * 60_000, 60)
    at = NOW + 60 * 60_000
    const logged = (await limits.read({ refresh: true })).find((a) => a.provider === 'codex')!
    expect(logged).toMatchObject({
      state: 'ok',
      stale: true,
      message: 'From your last Codex session',
      fetchedAt: new Date(NOW + 5 * 60_000).toISOString(),
    })
    expect(logged.windows.map((w) => w.usedPercent)).toEqual([60])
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

  test('a sign-in left open in the browser is ended by Cancel, or by the next one', async () => {
    const open: string[] = []
    const { host } = setup({
      findCli: (provider) => `/bin/${provider}`,
      // The real runner, with a tool that waits as a browser sign-in does.
      runCli: async (argv, timeoutMs, signal) => {
        const name = argv[0]!
        open.push(name)
        const code = await runProviderCli(['/bin/sleep', '60'], {}, timeoutMs, signal)
        open.splice(open.indexOf(name), 1)
        return code
      },
    })
    const limits = host()
    const abandoned = limits.renew('codex')
    await until(() => open.length === 1)
    limits.cancelRenew('claude')
    expect(open).toEqual(['/bin/codex'])
    const next = limits.renew('claude')
    await abandoned
    await until(() => open.includes('/bin/claude'))
    expect(open).toEqual(['/bin/claude'])
    limits.cancelRenew('claude')
    await next
    expect(open).toEqual([])
  })

  test('when Claude Code cannot renew, its browser sign-in opens; Codex signs in with its own', async () => {
    const runs: string[][] = []
    const signedIn: string[] = []
    const { home, host } = setup({
      findCli: (provider) => `/bin/${provider}`,
      runCli: async (argv) => {
        runs.push([...argv])
        return 1
      },
      signedIn: async (harnessId) => {
        signedIn.push(harnessId)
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
    // Dev view's launches look at the sign-ins again.
    expect(signedIn).toEqual(['claude-code', 'codex'])
    await expect(limits.renew('opencode')).rejects.toThrow()
  })

  test('an expired Claude token keeps the last reading on Home until Claude Code renews it', async () => {
    let at = NOW
    const ctx = setup({ now: () => at })
    const credentials = (token: string, expiresAt: number) =>
      write(join(ctx.home, '.claude', '.credentials.json'), {
        claudeAiOauth: { accessToken: token, expiresAt, subscriptionType: 'pro' },
      })
    credentials('first', NOW + 60_000)
    ctx.replies.set('api.anthropic.com', {
      status: 200,
      body: {
        five_hour: { utilization: 40, resets_at: new Date(NOW + 3_600_000).toISOString() },
        seven_day: { utilization: 10, resets_at: new Date(NOW + 86_400_000).toISOString() },
      },
    })
    const limits = ctx.host()
    expect((await limits.read()).find((a) => a.provider === 'claude')!.state).toBe('ok')

    // Hours later the token has expired and Claude Code has not run: the figures stay, marked.
    at = NOW + 2 * 3_600_000
    const sent = ctx.requests.length
    const stale = (await limits.read({ refresh: true })).find((a) => a.provider === 'claude')!
    expect(stale).toMatchObject({
      state: 'expired',
      stale: true,
      plan: 'Pro',
      fetchedAt: new Date(NOW).toISOString(),
    })
    // The 5-hour window reset since: nothing used is known since then.
    expect(stale.windows.map((window) => window.usedPercent)).toEqual([0, 10])
    // An expired token is never sent.
    expect(ctx.requests).toHaveLength(sent)
    // A restart still has them.
    expect((await ctx.host().read()).find((a) => a.provider === 'claude')!.stale).toBe(true)

    // Claude Code rotates its own sign-in; the next due read takes the new token.
    credentials('second', at + 8 * 3_600_000)
    at += 2 * 60_000
    await limits.read()
    const fresh = (await limits.read({ refresh: true })).find((a) => a.provider === 'claude')!
    expect(fresh).toMatchObject({ state: 'ok', fetchedAt: new Date(at).toISOString() })
    expect(fresh.stale).toBeUndefined()
    expect(ctx.requests.at(-1)!.headers.Authorization).toBe('Bearer second')
  })

  test('a failing provider keeps its last reading and is retried with growing waits', async () => {
    let at = NOW
    const ctx = setup({ now: () => at })
    write(join(ctx.home, '.codex', 'auth.json'), { tokens: { access_token: 't' } })
    ctx.replies.set('chatgpt.com', {
      status: 200,
      body: { rate_limit: { primary_window: { used_percent: 25, limit_window_seconds: 18_000 } } },
    })
    const limits = ctx.host()
    await limits.read()
    ctx.replies.set('chatgpt.com', { status: 503 })
    const attempts: number[] = []
    // Poll every 30 seconds for an hour, as Home does, while ChatGPT keeps failing.
    for (let step = 1; step <= 120; step += 1) {
      at = NOW + step * 30_000
      const before = ctx.requests.length
      await limits.read()
      // Let a background read settle before the next poll.
      await Bun.sleep(0)
      if (ctx.requests.length > before) attempts.push((at - NOW) / 60_000)
    }
    // 2 minutes after the good read, then 2, 4, 8, 16 and 30 minutes apart.
    expect(attempts).toEqual([2, 4, 8, 16, 32])
    const codex = (await limits.read()).find((a) => a.provider === 'codex')!
    expect(codex).toMatchObject({
      state: 'error',
      message: 'The provider answered 503',
      stale: true,
      fetchedAt: new Date(NOW).toISOString(),
    })
    expect(codex.windows[0]!.usedPercent).toBe(25)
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

  test('a cached warm poll reads each sign-in, file and key once', async () => {
    const home = tempDir()
    const stateDir = join(home, 'usage')
    write(join(home, '.claude', '.credentials.json'), {
      claudeAiOauth: {
        accessToken: ['claude', 'token'].join('-'),
        expiresAt: NOW + 3_600_000,
        subscriptionType: 'max',
      },
    })
    write(join(home, '.claude.json'), {
      oauthAccount: {
        accountUuid: '00000000-0000-4000-8000-000000000011',
        organizationUuid: '00000000-0000-4000-8000-000000000012',
      },
      projects: { filler: 'x'.repeat(20_000) },
    })
    write(join(home, '.codex', 'auth.json'), {
      tokens: {
        access_token: ['codex', 'token'].join('-'),
        account_id: 'acct-1',
        id_token: jwt({
          'https://api.openai.com/auth': {
            chatgpt_user_id: 'user-codex',
            chatgpt_account_id: 'acct-1',
          },
        }),
      },
    })
    write(join(home, '.grok', 'auth.json'), { token: ['grok', 'token'].join('-') })
    write(join(home, '.local', 'share', 'opencode', 'auth.json'), {
      'opencode-go': { key: ['oc', 'secret'].join('-') },
    })
    write(join(home, '.local', 'share', 'kilo', 'auth.json'), {
      kilo: { key: ['kilo', 'secret'].join('-') },
    })
    write(join(home, '.pi', 'agent', 'auth.json'), {
      deepseek: { key: ['deepseek', 'secret'].join('-') },
      openrouter: { key: ['openrouter', 'secret'].join('-') },
      moonshot: { key: ['moonshot', 'secret'].join('-') },
      minimax: { key: ['minimax', 'secret'].join('-') },
    })
    const claudeProfile = {
      id: '00000000-0000-4000-8000-000000000101',
      family: 'claude-code' as const,
      label: 'Work',
      home: join(home, 'provider-profiles', '00000000-0000-4000-8000-000000000101'),
    }
    const codexProfile = {
      id: '00000000-0000-4000-8000-000000000102',
      family: 'codex' as const,
      label: 'Team',
      home: join(home, 'provider-profiles', '00000000-0000-4000-8000-000000000102'),
    }
    write(join(claudeProfile.home, '.credentials.json'), {
      claudeAiOauth: {
        accessToken: ['profile', 'claude', 'token'].join('-'),
        expiresAt: NOW + 3_600_000,
      },
    })
    write(join(claudeProfile.home, '.claude.json'), {
      oauthAccount: { accountUuid: '00000000-0000-4000-8000-000000000201' },
    })
    write(join(codexProfile.home, 'auth.json'), {
      tokens: {
        access_token: ['profile', 'codex', 'token'].join('-'),
        account_id: 'acct-profile',
        id_token: jwt({
          'https://api.openai.com/auth': {
            chatgpt_user_id: 'user-profile',
            chatgpt_account_id: 'acct-profile',
          },
        }),
      },
    })
    const keys = new Map<string, string>([
      ['opencode', ['oc', 'secret'].join('-')],
      ['minimax', ['minimax', 'secret'].join('-')],
      ['deepseek', ['deepseek', 'secret'].join('-')],
      ['openrouter', ['openrouter', 'secret'].join('-')],
      ['moonshot', ['moonshot', 'secret'].join('-')],
      ['kilo', ['kilo', 'secret'].join('-')],
    ])
    let keyGets = 0
    let findCliCalls = 0
    let fetches = 0
    const host = createUsageLimitsHost({
      stateDir,
      home,
      platform: 'linux',
      env: {},
      now: () => NOW,
      keys: {
        get: (provider) => {
          keyGets += 1
          return keys.get(provider)
        },
        set: (provider, value) => void keys.set(provider, value),
        delete: (provider) => void keys.delete(provider),
      },
      findCli: (provider) => {
        findCliCalls += 1
        return provider === 'claude'
          ? '/bin/claude'
          : provider === 'codex'
            ? '/bin/codex'
            : undefined
      },
      profiles: () => [claudeProfile, codexProfile],
      fetch: async (url) => {
        fetches += 1
        const hostname = new URL(url).hostname
        if (hostname === 'api.anthropic.com')
          return { status: 200, json: async () => ({ five_hour: { utilization: 20 } }) }
        if (hostname === 'chatgpt.com')
          return {
            status: 200,
            json: async () => ({
              rate_limit: { primary_window: { used_percent: 10, limit_window_seconds: 18_000 } },
            }),
          }
        if (hostname === 'opencode.ai')
          return { status: 200, json: async () => ({ usage: { rolling: { percent: 5 } } }) }
        if (hostname === 'api.deepseek.com')
          return {
            status: 200,
            json: async () => ({ balance_infos: [{ currency: 'USD', total_balance: '1' }] }),
          }
        if (hostname === 'openrouter.ai')
          return { status: 200, json: async () => ({ data: { limit: 10, usage: 1 } }) }
        if (hostname === 'api.moonshot.ai')
          return { status: 200, json: async () => ({ data: { available_balance: 2 } }) }
        if (hostname === 'api.minimax.io')
          return { status: 200, json: async () => ({ model_remains: [] }) }
        if (hostname === 'api.kilo.ai')
          return { status: 200, json: async () => ({ data: { balance: 2 } }) }
        return { status: 404 }
      },
    })
    const first = await host.read({ refresh: true })
    expect(first).toHaveLength(12)
    const spy = spyOn(fs, 'readFileSync')
    keyGets = 0
    findCliCalls = 0
    fetches = 0
    let warm: Awaited<ReturnType<typeof host.read>>
    let readPaths: string[]
    try {
      warm = await host.read()
      readPaths = spy.mock.calls.map((call) => String(call[0]).slice(home.length))
    } finally {
      spy.mockRestore()
    }
    expect(warm).toEqual(first)
    // Per poll, not per provider: the store, each sign-in's own files, and each profile once.
    expect(readPaths.toSorted()).toEqual(
      [
        '/.claude.json',
        '/.codex/auth.json',
        '/usage/limits.json',
        `/provider-profiles/${claudeProfile.id}/.claude.json`,
        `/provider-profiles/${codexProfile.id}/auth.json`,
      ].toSorted()
    )
    // One key-store read per provider (was once per lookup) and one CLI probe per missing tool.
    expect(keyGets).toBe(10)
    expect(findCliCalls).toBe(2)
    expect(fetches).toBe(0)
    // A later poll is not served from the previous poll's memo: sign-in and key changes show up.
    write(join(home, '.claude.json'), {
      oauthAccount: { accountUuid: '00000000-0000-4000-8000-000000000099' },
    })
    keys.delete('deepseek')
    const later = await host.read()
    const claude = later.find(
      (account) => account.provider === 'claude' && account.profileId === undefined
    )!
    expect(claude.identity).toBe('verified')
    expect(claude.accountKey).not.toBe(
      first.find((account) => account.provider === 'claude' && account.profileId === undefined)!
        .accountKey
    )
    expect(later.find((account) => account.provider === 'deepseek')).toMatchObject({
      hasKey: false,
      state: 'off',
    })
  })

  test('a cached reading whose window reset since shows it unused, with no reset time', async () => {
    let at = NOW
    const ctx = setup({ now: () => at })
    write(join(ctx.home, '.codex', 'auth.json'), { tokens: { access_token: 't' } })
    ctx.replies.set('chatgpt.com', {
      status: 200,
      body: {
        rate_limit: {
          primary_window: {
            used_percent: 100,
            limit_window_seconds: 18_000,
            reset_at: (NOW + 3_600_000) / 1000,
          },
        },
      },
    })
    await ctx.host().read()
    // Opened again hours later: the saved reading answers first, but its session is long over.
    at = NOW + 8 * 3_600_000
    const codex = (await ctx.host().read()).find((a) => a.provider === 'codex')!
    expect(codex.windows[0]!.usedPercent).toBe(0)
    expect(codex.windows[0]!.resetsAt).toBeUndefined()
  })

  test('a new key is read at once, not answered by the old key read still in flight', async () => {
    const home = tempDir()
    let key = 'old'
    let releaseOld = () => {}
    const host = createUsageLimitsHost({
      stateDir: join(home, 'usage'),
      home,
      platform: 'linux',
      env: {},
      now: () => NOW,
      findCli: () => undefined,
      keys: {
        get: (p) => (p === 'deepseek' ? key : undefined),
        set: (_p, v) => void (key = v),
        delete: () => {},
      },
      fetch: async (_url, init) => {
        if (init.headers.Authorization === 'Bearer old') {
          await new Promise<void>((resolve) => (releaseOld = resolve))
          return { status: 401, json: async () => ({}) }
        }
        return {
          status: 200,
          json: async () => ({ balance_infos: [{ currency: 'USD', total_balance: '5' }] }),
        }
      },
    })
    const first = host.read()
    await Bun.sleep(0)
    const changed = host.connect('deepseek', true, 'new')
    await Bun.sleep(5)
    releaseOld()
    await first
    const row = (await changed).find((a) => a.provider === 'deepseek')!
    expect(row).toMatchObject({ state: 'ok', balance: { remaining: 5 } })
    // The old key's late answer does not replace the new one's.
    expect((await host.read()).find((a) => a.provider === 'deepseek')!.state).toBe('ok')
  })

  test('a renewal that fails keeps the last good figures', async () => {
    let at = NOW
    const ctx = setup({ now: () => at, findCli: () => '/bin/tool' })
    write(join(ctx.home, '.claude', '.credentials.json'), {
      claudeAiOauth: { accessToken: 'tok', expiresAt: NOW + 60_000 },
    })
    ctx.replies.set('api.anthropic.com', { status: 200, body: { seven_day: { utilization: 40 } } })
    const limits = ctx.host()
    await limits.read()
    at = NOW + 3_600_000
    expect(
      (await limits.read({ refresh: true })).find((a) => a.provider === 'claude')
    ).toMatchObject({ state: 'expired', stale: true })
    const after = (await limits.renew('claude')).find((a) => a.provider === 'claude')!
    expect(after).toMatchObject({ state: 'expired', stale: true })
    expect(after.windows.map((window) => window.usedPercent)).toEqual([40])
  })

  test('signing in to another account drops the figures of the one before', async () => {
    const ctx = setup()
    const signIn = (user: string) =>
      write(join(ctx.home, '.codex', 'auth.json'), {
        tokens: { access_token: user, id_token: jwt({ sub: user }) },
      })
    signIn('user-a')
    ctx.replies.set('chatgpt.com', {
      status: 200,
      body: { rate_limit: { primary_window: { used_percent: 100, limit_window_seconds: 18_000 } } },
    })
    const limits = ctx.host()
    await limits.read()
    // The spent account is swapped for another, whose first read fails.
    signIn('user-b')
    ctx.replies.set('chatgpt.com', { status: 503 })
    const failed = (await limits.read()).find((a) => a.provider === 'codex')!
    expect(failed).toMatchObject({ state: 'error', windows: [] })
    expect(ctx.requests.at(-1)!.headers.Authorization).toBe('Bearer user-b')
    // A restart checks the account of a saved reading too.
    signIn('user-a')
    expect((await ctx.host().read()).find((a) => a.provider === 'codex')!.windows).toEqual([])
    expect(ctx.requests.at(-1)!.headers.Authorization).toBe('Bearer user-a')
  })

  test('another ChatGPT account does not show the session log of the one before', async () => {
    let at = NOW
    const ctx = setup({ now: () => at })
    const signIn = (user: string) =>
      write(join(ctx.home, '.codex', 'auth.json'), {
        tokens: { access_token: user, id_token: jwt({ sub: user }) },
      })
    const logLine = (time: number, used: number) =>
      write(
        join(ctx.home, '.codex', 'sessions', '2026', '11', '17', 'rollout.jsonl'),
        JSON.stringify({
          timestamp: new Date(time).toISOString(),
          payload: { rate_limits: { primary: { used_percent: used, window_minutes: 300 } } },
        })
      )
    const codex = async (limits = ctx.host()) =>
      (await limits.read({ refresh: true })).find((a) => a.provider === 'codex')!
    ctx.replies.set('chatgpt.com', { status: 503 })
    signIn('user-a')
    logLine(NOW - 60_000, 100)
    const limits = ctx.host()
    expect((await codex(limits)).windows[0]!.usedPercent).toBe(100)

    at += 60_000
    signIn('user-b')
    expect(await codex(limits)).toMatchObject({ state: 'error', windows: [] })
    // Neither a later read nor a restart takes the old line for this account's.
    at += 60 * 60_000
    expect(await codex(limits)).toMatchObject({ state: 'error', windows: [] })
    at += 60 * 60_000
    expect(await codex()).toMatchObject({ state: 'error', windows: [] })
    // A session run since is this account's own.
    logLine(at, 7)
    at += 60 * 60_000
    expect((await codex()).windows[0]!.usedPercent).toBe(7)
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

  test("removing a pasted key does not start reading the tool's own sign-in", async () => {
    const { home, host, replies, requests } = setup()
    replies.set('opencode.ai', { status: 200, body: { usage: { rolling: { percent: 1 } } } })
    write(join(home, '.local', 'share', 'opencode', 'auth.json'), {
      opencode: { type: 'api', key: 'own-key' },
    })
    await host().connect('opencode', true, 'pasted')
    const openCode = (await host().connect('opencode', true, null)).find(
      (account) => account.provider === 'opencode'
    )!
    expect(openCode).toMatchObject({ connected: false, needsConsent: true, hasKey: false })
    expect(requests.map(({ headers }) => headers.Authorization)).toEqual(['Bearer pasted'])
  })

  test('a choice that cannot be saved is refused, not reported as saved', async () => {
    const { home, host } = setup()
    // A file where the data folder belongs: nothing can be written under it.
    write(join(home, 'data'), 'not a folder')
    write(join(home, '.codex', 'auth.json'), { tokens: { access_token: 't' } })
    await expect(host().connect('codex', false)).rejects.toThrow()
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

describe('Antigravity usage limits (agy usage --json)', () => {
  const sampleReply = {
    status: 'SUCCESS',
    command: {
      name: 'usage',
      data: {
        groups: [
          {
            name: 'Gemini Models',
            buckets: [
              {
                id: 'gemini-weekly',
                name: 'Weekly Limit Remaining',
                window: 'weekly',
                remaining_fraction: 0.84,
                reset_time: '2026-12-17T06:01:02Z',
              },
              {
                id: 'gemini-5h',
                name: 'Five Hour Limit Remaining',
                window: '5h',
                remaining_fraction: 0.54,
                reset_time: '2026-12-10T20:07:52Z',
              },
            ],
          },
          {
            name: 'Claude and GPT models',
            buckets: [
              {
                id: '3p-weekly',
                name: 'Weekly Limit Remaining',
                window: 'weekly',
                remaining_fraction: 1,
              },
              {
                id: '3p-5h',
                name: 'Five Hour Limit Remaining',
                window: '5h',
                remaining_fraction: 0.75,
              },
            ],
          },
        ],
      },
    },
  }

  test('parses Gemini and Claude/GPT quota buckets with 5-hour before weekly', () => {
    expect(parseAntigravityUsage(sampleReply)).toEqual({
      state: 'ok',
      windows: [
        {
          id: 'gemini-5h',
          label: '5-hour',
          usedPercent: 46,
          resetsAt: '2026-12-10T20:07:52.000Z',
        },
        {
          id: 'gemini-weekly',
          label: 'Week',
          usedPercent: 16,
          resetsAt: '2026-12-17T06:01:02.000Z',
        },
        {
          id: '3p-5h',
          label: 'Claude/GPT 5-hour',
          usedPercent: 25,
          modelFamily: 'claude/gpt',
        },
        {
          id: '3p-weekly',
          label: 'Claude/GPT Week',
          usedPercent: 0,
          modelFamily: 'claude/gpt',
        },
      ],
    })
    expect(parseAntigravityUsage({ status: 'ERROR', error: 'Not signed in' })).toEqual({
      state: 'expired',
      message: 'Sign in to Antigravity',
      windows: [],
    })
  })

  test('never runs agy until Connect, then reads via agy usage --json and renews via agy login', async () => {
    const stateDir = join(tempDir(), 'usage')
    const cliCalls: (readonly string[])[] = []
    const loginCalls: (readonly string[])[] = []
    let authed = false
    const host = createUsageLimitsHost({
      stateDir,
      home: tempDir(),
      platform: 'darwin',
      env: {},
      now: () => NOW,
      keychainHas: async () => false,
      findCli: (provider) => (provider === 'antigravity' ? '/opt/bin/agy' : undefined),
      runCli: async (argv) => {
        loginCalls.push(argv)
        authed = true
        return 0
      },
      runCliOutput: async (argv) => {
        cliCalls.push(argv)
        if (!authed) return { code: 1, stdout: '', stderr: 'Error: not logged in' }
        return { code: 0, stdout: JSON.stringify(sampleReply), stderr: '' }
      },
    })

    // Detected on disk, but waits for explicit Connect before running `agy`.
    const initial = (await host.read()).find((a) => a.provider === 'antigravity')
    expect(initial).toMatchObject({
      detected: true,
      connected: false,
      needsConsent: true,
      state: 'off',
      source: 'Antigravity CLI',
    })
    expect(cliCalls).toHaveLength(0)

    // After Connect, unauthenticated `agy usage --json` offers Sign in (`agy login`).
    const expired = (await host.connect('antigravity', true)).find(
      (a) => a.provider === 'antigravity'
    )
    expect(cliCalls).toEqual([['/opt/bin/agy', 'usage', '--json']])
    expect(expired).toMatchObject({
      state: 'expired',
      renew: 'sign_in',
      message: 'Sign in to Antigravity',
    })

    // Renew runs `agy login` and re-reads usage.
    const ok = (await host.renew('antigravity')).find((a) => a.provider === 'antigravity')
    expect(loginCalls).toEqual([['/opt/bin/agy', 'login']])
    expect(ok?.state).toBe('ok')
    expect(ok?.windows).toHaveLength(4)
  })

  test.skipIf(process.platform === 'win32')(
    'a helper agy leaves behind does not hold up the usage of every provider',
    async () => {
      const dir = tempDir()
      const agy = join(dir, 'agy')
      const helper = join(dir, 'helper.pid')
      // The helper inherits agy's output, so that stays open long after agy answered.
      writeFileSync(
        agy,
        `#!/bin/sh\n/bin/sleep 20 &\necho $! > '${helper}'\ncat <<'JSON'\n${JSON.stringify(sampleReply)}\nJSON\n`,
        { mode: 0o755 }
      )
      const host = createUsageLimitsHost({
        stateDir: join(dir, 'usage'),
        home: dir,
        platform: 'linux',
        env: {},
        now: () => NOW,
        findCli: (provider) => (provider === 'antigravity' ? agy : undefined),
      })
      try {
        const accounts = await Promise.race([
          host.connect('antigravity', true),
          Bun.sleep(8_000).then(() => []),
        ])
        const account = accounts.find((a) => a.provider === 'antigravity')
        expect(account).toMatchObject({ state: 'ok' })
        expect(account?.windows).toHaveLength(4)
      } finally {
        process.kill(Number(fs.readFileSync(helper, 'utf8')), 'SIGKILL')
      }
    },
    15_000
  )

  test('isolated profiles never detect or run agy', async () => {
    const cliCalls: (readonly string[])[] = []
    const host = createUsageLimitsHost({
      stateDir: join(tempDir(), 'usage'),
      hostSignIns: false,
      findCli: () => '/opt/bin/agy',
      runCliOutput: async (argv) => {
        cliCalls.push(argv)
        return { code: 0, stdout: JSON.stringify(sampleReply), stderr: '' }
      },
    })
    const account = (await host.read()).find((a) => a.provider === 'antigravity')
    expect(account).toMatchObject({ detected: false, connected: false, state: 'missing' })
    expect(cliCalls).toHaveLength(0)
  })
})

describe('Grok Build usage limits (grok usage --json)', () => {
  const reply = (usedPercent: number) =>
    JSON.stringify({
      status: 'ok',
      plan: 'Pro',
      period: 'weekly',
      usedPercent,
      resetsAt: '2026-11-20T00:00:00Z',
      payAsYouGo: { mode: 'disabled' },
      partialFailure: null,
    })
  function setup(options: { hostSignIns?: boolean } = {}) {
    const home = tempDir()
    const calls: (readonly string[])[] = []
    const logins: (readonly string[])[] = []
    const auth = join(home, '.grok', 'auth.json')
    const state = {
      cli: '/opt/.grok/bin/grok' as string | undefined,
      answer: { code: 0, stdout: reply(42), stderr: '' },
      at: NOW,
    }
    const host = createUsageLimitsHost({
      stateDir: join(home, 'usage'),
      home,
      platform: 'linux',
      env: {},
      now: () => state.at,
      hostSignIns: options.hostSignIns ?? true,
      findCli: (provider) => (provider === 'grok' ? state.cli : undefined),
      runCli: async (argv) => {
        logins.push(argv)
        write(auth, {})
        return 0
      },
      runCliOutput: async (argv) => {
        calls.push(argv)
        return state.answer
      },
    })
    const row = async () =>
      (await host.read({ refresh: true })).find((account) => account.provider === 'grok')!
    return { auth, calls, logins, state, host, row }
  }

  test('installed and signed in: read with no click', async () => {
    const { auth, calls, row } = setup()
    write(auth, {})
    expect(await row()).toMatchObject({
      label: 'Grok Build',
      connected: true,
      needsConsent: false,
      state: 'ok',
      plan: 'Pro',
      windows: [{ label: 'Week', usedPercent: 42 }],
    })
    expect(calls).toEqual([['/opt/.grok/bin/grok', 'usage', '--json']])
  })

  test('turned off, it is not run', async () => {
    const { auth, calls, host, row } = setup()
    write(auth, {})
    await host.connect('grok', false)
    expect(await row()).toMatchObject({ connected: false, state: 'off' })
    expect(calls).toHaveLength(0)
  })

  test('signed out: Sign in runs grok login, then the usage shows', async () => {
    const { calls, host, logins, row } = setup()
    const before = await row()
    expect(before).toMatchObject({
      state: 'missing',
      message: 'Sign in to Grok Build',
      renew: 'sign_in',
    })
    expect(before.installUrl).toBeUndefined()
    expect(calls).toHaveLength(0)
    const after = (await host.renew('grok')).find((account) => account.provider === 'grok')
    expect(logins).toEqual([['/opt/.grok/bin/grok', 'login']])
    expect(after).toMatchObject({ connected: true, state: 'ok' })
  })

  test('not installed: the row says so and links to the download', async () => {
    const { auth, row, state } = setup()
    write(auth, {})
    state.cli = undefined
    const account = await row()
    expect(account).toMatchObject({
      state: 'missing',
      message: 'Install Grok Build to sign in',
      installUrl: 'https://grok.com/product/build',
    })
    expect(account.renew).toBeUndefined()
  })

  test('each way the tool cannot answer says what to do', async () => {
    const { auth, row, state } = setup()
    write(auth, {})
    const answers = [
      [
        { code: 1, stdout: '', stderr: 'Error: Not signed in. To authenticate, run:' },
        { state: 'expired', message: 'Sign in to Grok Build', renew: 'sign_in' },
      ],
      [
        {
          code: 1,
          stdout: '',
          stderr: "Error: `grok usage` can't show your plan's usage here yet.",
        },
        { state: 'error', message: 'Update Grok Build to see its limits here' },
      ],
      [
        { code: 0, stdout: 'Usage limits are managed by your team.\n', stderr: '' },
        { state: 'ok', message: 'Your team manages these limits', windows: [] },
      ],
      [
        { code: 0, stdout: 'hello', stderr: '' },
        { state: 'error', message: 'Unexpected Grok Build usage reply' },
      ],
    ] as const
    for (const [answer, expected] of answers) {
      state.answer = answer
      state.at += 60 * 60_000
      expect(await row()).toMatchObject(expected)
    }
  })

  test('figures from before a sign-out are not shown for the next account', async () => {
    const { auth, row, state } = setup()
    write(auth, {})
    expect((await row()).windows).toHaveLength(1)
    rmSync(auth)
    expect((await row()).state).toBe('missing')
    write(auth, {})
    state.answer = { code: 1, stdout: '', stderr: 'offline' }
    expect(await row()).toMatchObject({ state: 'error', windows: [] })
  })

  test('an isolated profile neither looks for nor runs it', async () => {
    const { auth, calls, row } = setup({ hostSignIns: false })
    write(auth, {})
    const account = await row()
    expect(account).toMatchObject({ detected: false, state: 'missing' })
    expect(account.installUrl).toBeUndefined()
    expect(calls).toHaveLength(0)
  })

  test("another tool named grok is never run, and does not hide Grok Build's own", () => {
    const at = (paths: Readonly<Record<string, string>>) =>
      findGrokCli(
        { HOME: '/home/me', PATH: '/usr/bin' },
        { isRegularFile: (path) => path in paths, realPath: (path) => paths[path] ?? null }
      )
    const other = { '/usr/bin/grok': '/usr/lib/node_modules/@vibe-kit/grok-cli/dist/index.js' }
    const own = '/home/me/.grok/downloads/agent-host-2.0.31-linux-x86_64'
    expect(at(other)).toBeUndefined()
    expect(at({ ...other, '/home/me/.grok/bin/grok': own })).toBe(own)
    const npm = '/usr/lib/node_modules/@xai-official/grok/bin/grok'
    expect(at({ '/usr/bin/grok': npm })).toBe(npm)
  })
})

describe('API credit and token-plan providers', () => {
  test('parses MiniMax, DeepSeek, OpenRouter, Moonshot, and Kilo replies', () => {
    expect(
      parseMiniMaxUsage({ data: { remains_percent: 72.5, reset_in_seconds: 3600 } }, NOW)
    ).toEqual({
      state: 'ok',
      plan: 'Token Plan',
      windows: [
        {
          id: 'window',
          label: 'Window',
          usedPercent: 27.5,
          resetsAt: new Date(NOW + 3_600_000).toISOString(),
        },
      ],
    })

    expect(
      parseDeepSeekBalance({
        is_available: true,
        balance_infos: [
          { currency: 'CNY', total_balance: '100.00' },
          { currency: 'USD', total_balance: '14.25' },
        ],
      })
    ).toEqual({
      state: 'ok',
      windows: [],
      balance: { remaining: 14.25, currency: 'USD' },
    })

    expect(parseOpenRouterKey({ data: { limit: 20, limit_remaining: 15, usage: 5 } })).toEqual({
      state: 'ok',
      windows: [{ id: 'limit', label: 'Limit', usedPercent: 25 }],
      balance: { remaining: 15, currency: 'USD', limit: 20, spent: 5 },
    })

    expect(parseOpenRouterCredits({ data: { total_credits: 50, total_usage: 12.5 } })).toEqual({
      state: 'ok',
      windows: [{ id: 'credits', label: 'Credits', usedPercent: 25 }],
      balance: { remaining: 37.5, currency: 'USD', limit: 50, spent: 12.5 },
    })

    expect(parseMoonshotBalance({ status: true, data: { available_balance: 9.5 } })).toEqual({
      state: 'ok',
      windows: [],
      balance: { remaining: 9.5, currency: 'USD' },
    })

    expect(parseKiloBalance({ balance: 18.4 })).toEqual({
      state: 'ok',
      windows: [],
      balance: { remaining: 18.4, currency: 'USD' },
    })
  })

  test('MiniMax: the documented reply gives the 5-hour and weekly windows', () => {
    const pool = {
      model_name: 'general',
      current_interval_used_percent: '8%',
      current_interval_total_percent: '100%',
      current_interval_status: 1,
      remains_time: 1_553_506,
      current_weekly_used_percent: '19%',
      current_weekly_total_percent: '100%',
      current_weekly_status: 1,
      weekly_end_time: NOW + 544_690_664,
      weekly_remains_time: 544_690_664,
    }
    const reply = (over: object) => ({
      model_remains: [{ ...pool, ...over }],
      base_resp: { status_code: 0, status_msg: 'success' },
    })
    const windows = (over: object) =>
      parseMiniMaxUsage(reply(over), NOW).windows.map((w) => [w.label, w.usedPercent, w.resetsAt])
    const weekly = ['Week', 19, new Date(NOW + 544_690_664).toISOString()]
    // `remains_time` counts milliseconds.
    expect(windows({})).toEqual([['5-hour', 8, new Date(NOW + 1_553_506).toISOString()], weekly])
    // Status 3: that window has no limit.
    expect(windows({ current_interval_status: 3 })).toEqual([weekly])
  })

  test('MiniMax: a refused key and a key with no plan say so, though the reply is a 200', () => {
    expect(parseMiniMaxUsage({ base_resp: { status_code: 1016 } }, NOW)).toMatchObject({
      state: 'expired',
      message: 'MiniMax no longer accepts this key',
    })
    expect(
      parseMiniMaxUsage({ model_remains: null, base_resp: { status_code: 0 } }, NOW)
    ).toMatchObject({ state: 'error', message: 'No MiniMax token plan on this key' })
  })

  test('MiniMax: a refused key does not stop the next one from being read', async () => {
    const home = tempDir()
    const host = createUsageLimitsHost({
      stateDir: join(home, 'usage'),
      home,
      platform: 'linux',
      env: { MINIMAX_API_KEY: 'good' },
      now: () => NOW,
      findCli: () => undefined,
      keys: { get: (p) => (p === 'minimax' ? 'bad' : undefined), set: () => {}, delete: () => {} },
      fetch: async (_url, init) => ({
        status: 200,
        json: async () =>
          init.headers.Authorization === 'Bearer good'
            ? { model_remains: [{ current_weekly_used_percent: '19%' }] }
            : { base_resp: { status_code: 1016 } },
      }),
    })
    const row = (await host.read()).find((a) => a.provider === 'minimax')!
    expect(row).toMatchObject({ state: 'ok', windows: [{ label: 'Week', usedPercent: 19 }] })
  })

  test('DeepSeek shows the currency that holds money when the dollar balance is empty', () => {
    expect(
      parseDeepSeekBalance({
        balance_infos: [
          { currency: 'CNY', total_balance: '100.00' },
          { currency: 'USD', total_balance: '0.00' },
        ],
      }).balance
    ).toEqual({ remaining: 100, currency: 'CNY' })
  })

  test('an accepted OpenRouter key that may not read credits is not called refused', async () => {
    const home = tempDir()
    const host = createUsageLimitsHost({
      stateDir: join(home, 'usage'),
      home,
      platform: 'linux',
      env: {},
      now: () => NOW,
      findCli: () => undefined,
      keys: { get: (p) => (p === 'openrouter' ? 'k' : undefined), set: () => {}, delete: () => {} },
      fetch: async (url) =>
        url.endsWith('/credits')
          ? { status: 403, json: async () => ({}) }
          : { status: 200, json: async () => ({ data: { limit: null, usage: 3 } }) },
    })
    expect((await host.read()).find((a) => a.provider === 'openrouter')).toMatchObject({
      state: 'error',
      message: 'Reading credits needs an OpenRouter management key',
    })
  })

  test('a provider key is sent with redirects refused', async () => {
    const home = tempDir()
    const redirects: unknown[] = []
    const stub = spyOn(globalThis, 'fetch').mockImplementation((async (
      _url: string,
      init?: RequestInit
    ) => {
      redirects.push(init?.redirect)
      return Response.json({ balance: 1 })
    }) as unknown as typeof fetch)
    try {
      const host = createUsageLimitsHost({
        stateDir: join(home, 'usage'),
        home,
        platform: 'linux',
        env: {},
        findCli: () => undefined,
        keys: { get: (p) => (p === 'kilo' ? 'k' : undefined), set: () => {}, delete: () => {} },
      })
      await host.read()
    } finally {
      stub.mockRestore()
    }
    expect(redirects).toEqual(['error'])
  })

  test('a read refuses a redirected answer, with a sign-in and with a key', async () => {
    const home = tempDir()
    write(join(home, '.claude', '.credentials.json'), {
      claudeAiOauth: { accessToken: 'claude-token', expiresAt: NOW + 3_600_000 },
    })
    write(join(home, '.pi', 'agent', 'auth.json'), { deepseek: { key: 'fixture-key' } })
    const asked: Array<{ host: string; redirect?: string }> = []
    const network = spyOn(globalThis, 'fetch').mockImplementation((async (
      url: string,
      init?: RequestInit
    ) => {
      asked.push({ host: new URL(url).host, redirect: init?.redirect })
      return Response.json({ balance_infos: [{ currency: 'USD', total_balance: '12.50' }] })
    }) as unknown as typeof fetch)
    try {
      const host = createUsageLimitsHost({
        stateDir: join(home, 'data', 'usage'),
        home,
        platform: 'linux',
        env: {},
        now: () => NOW,
        findCli: () => undefined,
      })
      await host.connect('claude', true)
      await host.connect('deepseek', true)
      const hosts = new Set(asked.map((request) => request.host))
      expect(hosts).toEqual(new Set(['api.anthropic.com', 'api.deepseek.com']))
      expect(asked.every((request) => request.redirect === 'error')).toBe(true)
    } finally {
      network.mockRestore()
    }
  })

  test('MiniMax: the documented reply gives the 5-hour and weekly windows', () => {
    const pool = {
      model_name: 'general',
      current_interval_used_percent: '8%',
      current_interval_total_percent: '100%',
      current_interval_status: 1,
      remains_time: 1_553_506,
      current_weekly_used_percent: '19%',
      current_weekly_total_percent: '100%',
      current_weekly_status: 1,
      weekly_end_time: NOW + 544_690_664,
      weekly_remains_time: 544_690_664,
    }
    const reply = (over: object) => ({
      model_remains: [{ ...pool, ...over }],
      base_resp: { status_code: 0, status_msg: 'success' },
    })
    const windows = (over: object) =>
      parseMiniMaxUsage(reply(over), NOW).windows.map((w) => [w.label, w.usedPercent, w.resetsAt])
    const weekly = ['Week', 19, new Date(NOW + 544_690_664).toISOString()]
    // `remains_time` counts milliseconds.
    expect(windows({})).toEqual([['5-hour', 8, new Date(NOW + 1_553_506).toISOString()], weekly])
    // Status 3: that window has no limit.
    expect(windows({ current_interval_status: 3 })).toEqual([weekly])
  })

  test('MiniMax: a refused key and a key with no plan say so, though the reply is a 200', () => {
    expect(parseMiniMaxUsage({ base_resp: { status_code: 1016 } }, NOW)).toMatchObject({
      state: 'expired',
      message: 'MiniMax no longer accepts this key',
    })
    expect(
      parseMiniMaxUsage({ model_remains: null, base_resp: { status_code: 0 } }, NOW)
    ).toMatchObject({ state: 'error', message: 'No MiniMax token plan on this key' })
  })

  test('MiniMax: a refused key does not stop the next one from being read', async () => {
    const home = tempDir()
    const host = createUsageLimitsHost({
      stateDir: join(home, 'usage'),
      home,
      platform: 'linux',
      env: { MINIMAX_API_KEY: 'good' },
      now: () => NOW,
      findCli: () => undefined,
      keys: { get: (p) => (p === 'minimax' ? 'bad' : undefined), set: () => {}, delete: () => {} },
      fetch: async (_url, init) => ({
        status: 200,
        json: async () =>
          init.headers.Authorization === 'Bearer good'
            ? { model_remains: [{ current_weekly_used_percent: '19%' }] }
            : { base_resp: { status_code: 1016 } },
      }),
    })
    const row = (await host.read()).find((a) => a.provider === 'minimax')!
    expect(row).toMatchObject({ state: 'ok', windows: [{ label: 'Week', usedPercent: 19 }] })
  })

  test('DeepSeek shows the currency that holds money when the dollar balance is empty', () => {
    expect(
      parseDeepSeekBalance({
        balance_infos: [
          { currency: 'CNY', total_balance: '100.00' },
          { currency: 'USD', total_balance: '0.00' },
        ],
      }).balance
    ).toEqual({ remaining: 100, currency: 'CNY' })
  })

  test('an accepted OpenRouter key that may not read credits is not called refused', async () => {
    const home = tempDir()
    const host = createUsageLimitsHost({
      stateDir: join(home, 'usage'),
      home,
      platform: 'linux',
      env: {},
      now: () => NOW,
      findCli: () => undefined,
      keys: { get: (p) => (p === 'openrouter' ? 'k' : undefined), set: () => {}, delete: () => {} },
      fetch: async (url) =>
        url.endsWith('/credits')
          ? { status: 403, json: async () => ({}) }
          : { status: 200, json: async () => ({ data: { limit: null, usage: 3 } }) },
    })
    expect((await host.read()).find((a) => a.provider === 'openrouter')).toMatchObject({
      state: 'error',
      message: 'Reading credits needs an OpenRouter management key',
    })
  })

  test('a provider key is sent with redirects refused', async () => {
    const home = tempDir()
    const redirects: unknown[] = []
    const stub = spyOn(globalThis, 'fetch').mockImplementation((async (
      _url: string,
      init?: RequestInit
    ) => {
      redirects.push(init?.redirect)
      return Response.json({ balance: 1 })
    }) as unknown as typeof fetch)
    try {
      const host = createUsageLimitsHost({
        stateDir: join(home, 'usage'),
        home,
        platform: 'linux',
        env: {},
        findCli: () => undefined,
        keys: { get: (p) => (p === 'kilo' ? 'k' : undefined), set: () => {}, delete: () => {} },
      })
      await host.read()
    } finally {
      stub.mockRestore()
    }
    expect(redirects).toEqual(['error'])
  })

  test('does not read harness auth files or provider environment values before Connect', async () => {
    const home = tempDir()
    const pi = join(home, '.pi', 'agent', 'auth.json')
    const opencode = join(home, '.local', 'share', 'opencode', 'auth.json')
    write(pi, { deepseek: { key: 'fixture-key' } })
    write(opencode, { openrouter: { key: 'other-fixture-key' } })
    let environmentReads = 0
    const authReads = spyOn(fs, 'readFileSync')
    const requests: { url: string; authorization?: string; redirect?: string }[] = []
    try {
      const host = createUsageLimitsHost({
        stateDir: join(home, 'data', 'usage'),
        home,
        platform: 'linux',
        env: {
          get DEEPSEEK_API_KEY() {
            environmentReads += 1
            return undefined
          },
        },
        now: () => NOW,
        findCli: () => undefined,
        fetch: async (url, options) => {
          requests.push({
            url,
            authorization: options.headers.Authorization,
            redirect: options.redirect,
          })
          return {
            status: 200,
            json: async () => ({ balance_infos: [{ currency: 'USD', total_balance: '12.50' }] }),
          }
        },
      })
      const seenAuthFiles = () =>
        authReads.mock.calls.filter(([path]) => path === pi || path === opencode)
      const before = (await host.read()).find((row) => row.provider === 'deepseek')
      expect(before).toMatchObject({ detected: true, needsConsent: true, connected: false })
      expect(requests).toEqual([])
      expect(environmentReads).toBe(0)
      expect(seenAuthFiles()).toHaveLength(0)
      await host.connect('deepseek', true)
      expect(environmentReads).toBeGreaterThan(0)
      expect(seenAuthFiles().some(([path]) => path === pi)).toBe(true)
      expect(requests).toEqual([
        {
          url: 'https://api.deepseek.com/user/balance',
          authorization: 'Bearer fixture-key',
          redirect: 'error',
        },
      ])
      const previous = seenAuthFiles().length
      const beforeOff = environmentReads
      await host.connect('deepseek', false)
      expect(environmentReads).toBe(beforeOff)
      expect(seenAuthFiles()).toHaveLength(previous)
      expect(requests).toHaveLength(1)
    } finally {
      authReads.mockRestore()
    }
  })

  test('detects DeepSeek key from Pi auth.json, waits for Connect, then reads balance', async () => {
    const home = tempDir()
    write(join(home, '.pi', 'agent', 'auth.json'), {
      deepseek: { type: 'api_key', key: 'ds-pi-key' },
    })
    const requests: string[] = []
    const host = createUsageLimitsHost({
      stateDir: join(home, 'data', 'usage'),
      home,
      platform: 'linux',
      env: {},
      now: () => NOW,
      findCli: () => undefined,
      fetch: async (url) => {
        requests.push(url)
        return {
          status: 200,
          json: async () => ({
            is_available: true,
            balance_infos: [{ currency: 'USD', total_balance: '12.50' }],
          }),
        }
      },
    })

    const initial = (await host.read()).find((a) => a.provider === 'deepseek')
    expect(initial).toMatchObject({
      kind: 'api_credits',
      family: 'deepseek',
      detected: true,
      connected: false,
      needsConsent: true,
      acceptsKey: true,
      state: 'off',
    })
    expect(requests).toHaveLength(0)

    const connected = (await host.connect('deepseek', true)).find((a) => a.provider === 'deepseek')
    expect(requests).toEqual(['https://api.deepseek.com/user/balance'])
    expect(connected).toMatchObject({
      state: 'ok',
      balance: { remaining: 12.5, currency: 'USD' },
    })
  })
})
