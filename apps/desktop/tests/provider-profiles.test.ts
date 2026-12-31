import { afterEach, describe, expect, spyOn, test } from 'bun:test'
import * as fs from 'node:fs'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { whileUnreadable } from './fs-faults'
import {
  claudeAccountIdentity,
  claudeKeychainService,
  codexAccountIdentity,
  createProviderProfiles,
  providerAccountKey,
  type ProviderProfilesInput,
} from '../shell/src/provider-profiles'
import {
  createUsageLimitsHost,
  markSameAccounts,
  type UsageLimitsFetch,
} from '../shell/src/usage-limits'

const NOW = Date.parse('2026-12-15T12:00:00Z')
const scratch: string[] = []
const tempDir = () => {
  const dir = mkdtempSync(join(tmpdir(), 'adea-profiles-'))
  scratch.push(dir)
  return dir
}
afterEach(() => {
  for (const dir of scratch.splice(0)) rmSync(dir, { recursive: true, force: true })
})

// Fake credentials are built by concatenation so no scanner mistakes a fixture for a real secret.
const CANARY = ['canary', 'access', 'token', 'do-not-log'].join('-')
const jwt = (payload: Record<string, unknown>) =>
  ['e30', Buffer.from(JSON.stringify(payload)).toString('base64url'), 'sig'].join('.')
const write = (path: string, value: unknown) => {
  mkdirSync(join(path, '..'), { recursive: true })
  writeFileSync(path, JSON.stringify(value))
}

type Call = { argv: readonly string[]; env: Readonly<Record<string, string>> }

function harness(overrides: Partial<ProviderProfilesInput> = {}) {
  const root = join(tempDir(), 'provider-profiles')
  const calls: Call[] = []
  const signInAs: { claude?: { user: string; org?: string }; codex?: { user: string } } = {}
  const active = new Map<string, number>()
  const profiles = createProviderProfiles({
    root,
    platform: 'linux',
    now: () => NOW,
    findCli: (family) => (family === 'codex' ? '/bin/codex' : '/bin/claude'),
    // Stands in for the tool's own browser sign-in: it writes only inside the home it was given.
    runCli: async (argv, env) => {
      calls.push({ argv, env })
      const claudeHome = env.CLAUDE_CONFIG_DIR
      const codexHome = env.CODEX_HOME
      if (argv.includes('login') && claudeHome && signInAs.claude) {
        write(join(claudeHome, '.credentials.json'), {
          claudeAiOauth: { accessToken: CANARY, expiresAt: NOW + 3_600_000 },
        })
        write(join(claudeHome, '.claude.json'), {
          oauthAccount: {
            accountUuid: signInAs.claude.user,
            organizationUuid: signInAs.claude.org,
            emailAddress: 'same@example.com',
          },
        })
      }
      if (argv.includes('login') && codexHome && signInAs.codex) {
        write(join(codexHome, 'auth.json'), {
          tokens: {
            access_token: CANARY,
            id_token: jwt({
              'https://api.openai.com/auth': {
                chatgpt_user_id: signInAs.codex.user,
                chatgpt_account_id: 'acct-1',
              },
            }),
          },
        })
      }
      if (argv.includes('logout') && claudeHome)
        rmSync(join(claudeHome, '.credentials.json'), { force: true })
      return 0
    },
    activeRuns: (id) => active.get(id) ?? 0,
    ...overrides,
  })
  return { profiles, root, calls, signInAs, active }
}

describe('isolated provider profiles', () => {
  test('two accounts sign in independently, each in its own owner-only home', async () => {
    const { profiles, root, calls, signInAs } = harness()
    const work = await profiles.add({ family: 'claude-code', label: 'Work' })
    const personal = await profiles.add({ family: 'claude-code', label: 'Personal' })
    expect(work.signedIn).toBe(false)
    signInAs.claude = { user: 'user-a', org: 'org-a' }
    await profiles.signIn(work.id)
    signInAs.claude = { user: 'user-b', org: 'org-b' }
    await profiles.signIn(personal.id)

    expect(calls.map((call) => call.argv)).toEqual([
      ['/bin/claude', 'auth', 'login'],
      ['/bin/claude', 'auth', 'login'],
    ])
    expect(calls[0]!.env).toEqual({ CLAUDE_CONFIG_DIR: join(root, work.id) })
    expect(calls[1]!.env).toEqual({ CLAUDE_CONFIG_DIR: join(root, personal.id) })
    expect((statSync(join(root, work.id)).mode & 0o777).toString(8)).toBe('700')
    expect((statSync(join(root, 'profiles.json')).mode & 0o777).toString(8)).toBe('600')

    const listed = await profiles.list()
    expect(listed.map((entry) => [entry.label, entry.signedIn, entry.identity])).toEqual([
      ['Work', true, 'verified'],
      ['Personal', true, 'verified'],
    ])
    // Two different accounts with the same email are never "the same account".
    expect(listed.some((entry) => entry.sameAsProfileId)).toBe(false)
    // Nothing the renderer receives carries a path or a token.
    const wire = JSON.stringify(listed)
    expect(wire).not.toContain(CANARY)
    expect(wire).not.toContain(root)
    expect(wire).not.toContain('example.com')
  })

  test('the same provider account twice is recognised by its ids, not its email', async () => {
    const own = claudeAccountIdentity('/nonexistent')
    expect(own).toEqual({ state: 'unverified' })
    const { profiles, signInAs } = harness({
      systemIdentity: () => ({
        state: 'verified',
        accountKey: providerAccountKey('claude-code', { user: 'user-a', org: 'org-a' }),
      }),
    })
    const first = await profiles.add({ family: 'claude-code', label: 'One' })
    const second = await profiles.add({ family: 'claude-code', label: 'Two' })
    signInAs.claude = { user: 'user-a', org: 'org-a' }
    await profiles.signIn(first.id)
    await profiles.signIn(second.id)
    const [one, two] = await profiles.list()
    expect(one).toMatchObject({ sameAsSystemDefault: true })
    expect(one!.sameAsProfileId).toBeUndefined()
    expect(two).toMatchObject({ sameAsSystemDefault: true, sameAsProfileId: first.id })
  })

  test('launch environment: only that home, refused for another family or signed out', async () => {
    const { profiles, root, signInAs } = harness()
    const codex = await profiles.add({ family: 'codex', label: 'Team' })
    expect(readFileSync(join(root, codex.id, 'config.toml'), 'utf8')).toContain(
      'cli_auth_credentials_store = "file"'
    )
    await expect(profiles.launchEnv(codex.id, 'codex')).rejects.toMatchObject({
      code: 'auth_required',
    })
    signInAs.codex = { user: 'user-c' }
    await profiles.signIn(codex.id)
    expect(await profiles.launchEnv(codex.id, 'codex')).toEqual({
      CODEX_HOME: join(root, codex.id),
    })
    await expect(profiles.launchEnv(codex.id, 'claude-code')).rejects.toMatchObject({
      code: 'identity_mismatch',
    })
    await expect(
      profiles.launchEnv('00000000-0000-4000-8000-000000000000', 'codex')
    ).rejects.toMatchObject({ code: 'not_found' })
    expect(codexAccountIdentity(join(root, codex.id, 'auth.json'))).toEqual({
      state: 'verified',
      accountKey: providerAccountKey('codex', { user: 'user-c', org: 'acct-1' }),
    })
  })

  test('remove signs the tool out of that home, deletes it, and is refused while a run uses it', async () => {
    const { profiles, root, calls, signInAs, active } = harness()
    const work = await profiles.add({ family: 'claude-code', label: 'Work' })
    signInAs.claude = { user: 'user-a' }
    await profiles.signIn(work.id)
    active.set(work.id, 1)
    await expect(profiles.remove(work.id)).rejects.toMatchObject({ code: 'invalid_state' })
    expect(existsSync(join(root, work.id))).toBe(true)
    active.set(work.id, 0)
    await profiles.remove(work.id)
    expect(calls.at(-1)).toEqual({
      argv: ['/bin/claude', 'auth', 'logout'],
      env: { CLAUDE_CONFIG_DIR: join(root, work.id) },
    })
    expect(existsSync(join(root, work.id))).toBe(false)
    expect(await profiles.list()).toEqual([])
  })

  test('a removal stopped at its save leaves the account listed, signed out and removable', async () => {
    const { profiles, root, signInAs } = harness({ findCli: () => undefined })
    const work = await profiles.add({ family: 'claude-code', label: 'Work' })
    signInAs.claude = { user: 'user-a' }
    write(join(root, work.id, '.credentials.json'), { claudeAiOauth: { accessToken: CANARY } })
    const store = join(root, 'profiles.json')
    const rename = fs.renameSync
    const killed = spyOn(fs, 'renameSync').mockImplementation((from, to) => {
      if (to === store) throw new Error('killed')
      rename(from, to)
    })
    try {
      await expect(profiles.remove(work.id)).rejects.toThrow('killed')
    } finally {
      killed.mockRestore()
    }
    expect(existsSync(join(root, work.id))).toBe(false)
    expect(await profiles.list()).toMatchObject([{ id: work.id, signedIn: false }])
    await profiles.remove(work.id)
    expect(await profiles.list()).toEqual([])
  })

  test('a removal whose folder cannot be deleted keeps the account listed', async () => {
    const { profiles, root } = harness()
    const work = await profiles.add({ family: 'codex', label: 'Work' })
    const remove = fs.rmSync
    const busy = spyOn(fs, 'rmSync').mockImplementation((path, options) => {
      if (path === join(root, work.id)) throw Object.assign(new Error('EBUSY'), { code: 'EBUSY' })
      remove(path, options)
    })
    try {
      await expect(profiles.remove(work.id)).rejects.toThrow('EBUSY')
    } finally {
      busy.mockRestore()
    }
    expect((await profiles.list()).map(({ id }) => id)).toEqual([work.id])
  })

  test('an unreadable or damaged store refuses a new account and keeps the ones it lists', async () => {
    const { profiles, root } = harness()
    const store = join(root, 'profiles.json')
    await profiles.add({ family: 'claude-code', label: 'Work' })
    const saved = readFileSync(store, 'utf8')
    await whileUnreadable(store, () =>
      expect(profiles.add({ family: 'codex', label: 'Other' })).rejects.toMatchObject({
        code: 'corrupt_state',
      })
    )
    expect(readFileSync(store, 'utf8')).toBe(saved)
    for (const damaged of ['', saved.slice(0, -20), '[]', 'null']) {
      writeFileSync(store, damaged)
      await expect(profiles.add({ family: 'codex', label: 'Other' })).rejects.toMatchObject({
        code: 'corrupt_state',
      })
      expect(readFileSync(store, 'utf8')).toBe(damaged)
    }
  })

  test('capability gate, names and limits', async () => {
    const { profiles } = harness()
    await expect(profiles.add({ family: 'opencode', label: 'X' })).rejects.toMatchObject({
      code: 'capability_unavailable',
    })
    await expect(profiles.add({ family: 'codex', label: '' })).rejects.toMatchObject({
      code: 'invalid_state',
    })
    await profiles.add({ family: 'codex', label: 'Work' })
    await expect(profiles.add({ family: 'codex', label: 'work' })).rejects.toMatchObject({
      code: 'name_collision',
    })
    // The same name under another harness is another account.
    await profiles.add({ family: 'claude-code', label: 'Work' })
    expect(() => profiles.homeOf('../escape')).toThrow()
  })

  test('macOS: a Claude profile signed in to the Keychain is found by its own item name', async () => {
    const seen: string[] = []
    const { profiles, root } = harness({
      platform: 'darwin',
      keychainHas: async (service) => {
        seen.push(service)
        return true
      },
    })
    const work = await profiles.add({ family: 'claude-code', label: 'Work' })
    expect((await profiles.list())[0]!.signedIn).toBe(true)
    expect(new Set(seen)).toEqual(new Set([claudeKeychainService(join(root, work.id))]))
    expect(seen[0]).toMatch(/^Claude Code-credentials-[0-9a-f]{8}$/)
  })

  test('macOS: a Claude profile is still signed in when its Keychain item has another name', async () => {
    const { profiles, root } = harness({ platform: 'darwin', keychainHas: async () => false })
    const work = await profiles.add({ family: 'claude-code', label: 'Work' })
    expect((await profiles.list())[0]!.signedIn).toBe(false)
    writeFileSync(
      join(root, work.id, '.claude.json'),
      JSON.stringify({ oauthAccount: { accountUuid: 'acct-1', organizationUuid: 'org-1' } })
    )
    expect((await profiles.list())[0]!.signedIn).toBe(true)
  })

  test('a listing reads the profile store once and each sign-in file once', async () => {
    const { profiles, root } = harness({ findCli: () => undefined })
    const claude = await profiles.add({ family: 'claude-code', label: 'Claude' })
    const codex = await profiles.add({ family: 'codex', label: 'Codex' })
    const gemini = await profiles.add({ family: 'gemini', label: 'Gemini' })
    write(join(root, claude.id, '.credentials.json'), {
      claudeAiOauth: { accessToken: CANARY, expiresAt: NOW + 3_600_000 },
    })
    write(join(root, claude.id, '.claude.json'), {
      oauthAccount: { accountUuid: 'user-claude', organizationUuid: 'org-claude' },
    })
    write(join(root, codex.id, 'auth.json'), {
      tokens: {
        access_token: CANARY,
        account_id: 'acct-1',
        id_token: jwt({
          'https://api.openai.com/auth': {
            chatgpt_user_id: 'user-codex',
            chatgpt_account_id: 'acct-1',
          },
        }),
      },
    })
    write(join(root, gemini.id, '.gemini', 'oauth_creds.json'), {
      access_token: CANARY,
      refresh_token: CANARY,
      id_token: jwt({ sub: 'user-gemini' }),
    })
    const store = join(root, 'profiles.json')
    const reads = spyOn(fs, 'readFileSync')
    const parses = spyOn(JSON, 'parse')
    let listed: Awaited<ReturnType<typeof profiles.list>>
    let readPaths: unknown[] = []
    let parseCount = 0
    try {
      listed = await profiles.list()
      readPaths = reads.mock.calls.map(([path]) => path)
      parseCount = parses.mock.calls.length
    } finally {
      reads.mockRestore()
      parses.mockRestore()
    }
    expect(listed.map((entry) => [entry.label, entry.signedIn, entry.identity])).toEqual([
      ['Claude', true, 'verified'],
      ['Codex', true, 'verified'],
      ['Gemini', true, 'verified'],
    ])
    expect(readPaths.filter((path) => path === store)).toHaveLength(1)
    // profiles.json and the three sign-in files, once each: no per-profile store re-read for the
    // account identity and no second read of a credential file it already parsed.
    expect(
      readPaths.filter((path) => typeof path === 'string' && path.startsWith(root))
    ).toHaveLength(4)
    // The three file parses plus the two JWTs' payloads, not a second parse of each credential.
    expect(parseCount).toBe(6)
  })
})

describe('usage limits per account', () => {
  function usage(home: string, profileHome: string, fetch: UsageLimitsFetch) {
    return createUsageLimitsHost({
      stateDir: join(home, 'usage'),
      home,
      platform: 'linux',
      env: {},
      fetch,
      now: () => NOW,
      profiles: () => [{ id: 'p1', family: 'claude-code', label: 'Work', home: profileHome }],
    })
  }

  test('each account reads its own windows with its own token; one account is counted once', async () => {
    const home = tempDir()
    const profileHome = join(home, 'profile')
    const ownToken = ['own', 'token'].join('-')
    write(join(home, '.claude', '.credentials.json'), {
      claudeAiOauth: { accessToken: ownToken, expiresAt: NOW + 3_600_000 },
    })
    write(join(home, '.claude.json'), { oauthAccount: { accountUuid: 'user-a' } })
    write(join(profileHome, '.credentials.json'), {
      claudeAiOauth: { accessToken: CANARY, expiresAt: NOW + 3_600_000 },
    })
    write(join(profileHome, '.claude.json'), { oauthAccount: { accountUuid: 'user-b' } })
    const seen: string[] = []
    const host = usage(home, profileHome, async (_url, init) => {
      const token = init.headers.Authorization!.slice('Bearer '.length)
      seen.push(token)
      return {
        status: 200,
        json: async () => ({
          five_hour: {
            utilization: token === CANARY ? 80 : 10,
            resets_at: '2026-12-15T14:00:00Z',
          },
        }),
      }
    })
    const rows = (await host.read({ refresh: true })).filter((row) => row.provider === 'claude')
    expect(rows.map((row) => [row.profileLabel, row.windows[0]?.usedPercent, row.basis])).toEqual([
      [undefined, 10, 'provider'],
      ['Work', 80, 'provider'],
    ])
    expect(new Set(seen)).toEqual(new Set([ownToken, CANARY]))
    expect(rows.every((row) => row.identity === 'verified' && !row.sameAccountAs)).toBe(true)
    expect(JSON.stringify(rows)).not.toContain(CANARY)
    expect(JSON.stringify(rows)).not.toContain(profileHome)

    // Now the profile is signed in to the same account as the machine's own sign-in.
    write(join(profileHome, '.claude.json'), { oauthAccount: { accountUuid: 'user-a' } })
    const again = (await host.read()).filter((row) => row.provider === 'claude')
    expect(again[1]!.sameAccountAs).toBe('Claude')
  })

  test('a signed-out profile reads as missing and asks for nothing', async () => {
    const home = tempDir()
    let requests = 0
    const host = usage(home, join(home, 'gone'), async () => {
      requests += 1
      return { status: 500, json: async () => ({}) }
    })
    const row = (await host.read()).find((entry) => entry.profileId === 'p1')!
    expect(row).toMatchObject({ state: 'missing', detected: false, identity: 'unverified' })
    expect(requests).toBe(0)
  })

  test('an expired profile token is expired, never refreshed by ADEA', async () => {
    const home = tempDir()
    const profileHome = join(home, 'profile')
    write(join(profileHome, '.credentials.json'), {
      claudeAiOauth: { accessToken: CANARY, expiresAt: NOW - 1 },
    })
    let requests = 0
    const host = usage(home, profileHome, async () => {
      requests += 1
      return { status: 200, json: async () => ({}) }
    })
    const row = (await host.read({ refresh: true })).find((entry) => entry.profileId === 'p1')!
    expect(row.state).toBe('expired')
    expect(row.renew).toBeUndefined()
    expect(requests).toBe(0)
  })

  test('only verified identities are matched', () => {
    const base = {
      provider: 'codex' as const,
      kind: 'subscription' as const,
      family: 'codex',
      label: 'ChatGPT',
      source: 's',
      detected: true,
      connected: true,
      needsConsent: false,
      acceptsKey: false,
      hasKey: false,
      state: 'ok' as const,
      windows: [],
    }
    const marked = markSameAccounts([
      { ...base, identity: 'unverified' },
      { ...base, profileId: 'a', profileLabel: 'A', identity: 'unverified' },
      { ...base, profileId: 'b', profileLabel: 'B', identity: 'verified', accountKey: 'k' },
      { ...base, profileId: 'c', profileLabel: 'C', identity: 'verified', accountKey: 'k' },
    ])
    expect(marked.map((row) => row.sameAccountAs)).toEqual([
      undefined,
      undefined,
      undefined,
      'ChatGPT (B)',
    ])
  })

  test('an account is counted by a row that shows it, not by one that is off or has no figures', () => {
    const base = {
      provider: 'claude' as const,
      kind: 'subscription' as const,
      family: 'claude',
      label: 'Claude',
      source: 's',
      detected: true,
      connected: true,
      needsConsent: false,
      acceptsKey: false,
      hasKey: false,
      state: 'ok' as const,
      windows: [{ id: 'week', label: 'Week', usedPercent: 10 }],
      identity: 'verified' as const,
      accountKey: 'k',
    }
    const home = { ...base, profileId: 'b', profileLabel: 'Home' }
    // The first row is turned off: the second is the only one Home can show.
    expect(
      markSameAccounts([
        {
          ...base,
          profileId: 'a',
          profileLabel: 'Work',
          connected: false,
          state: 'off',
          windows: [],
        },
        home,
      ]).map((row) => row.sameAccountAs)
    ).toEqual([undefined, undefined])
    // The first row's sign-in expired with nothing kept: the second still has the figures.
    expect(
      markSameAccounts([{ ...base, state: 'expired', windows: [] }, home]).map(
        (row) => row.sameAccountAs
      )
    ).toEqual(['Claude (Home)', undefined])
  })
})
