// An isolated provider account that is removed, or whose list cannot be read, never leaves a
// sign-in behind and never loses the other accounts.
import { afterEach, describe, expect, test } from 'bun:test'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  truncateSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createProviderProfiles } from '../shell/src/provider-profiles'

const scratch: string[] = []
afterEach(() => {
  for (const dir of scratch.splice(0)) rmSync(dir, { recursive: true, force: true })
})

/** Codex as the tool: its login writes the sign-in into the home it was given. */
function codexAccounts() {
  const root = join(mkdtempSync(join(tmpdir(), 'adea-profile-removal-')), 'provider-profiles')
  scratch.push(join(root, '..'))
  const hold: { login?: Promise<void>; logout?: Promise<void> } = {}
  const calls: string[] = []
  const profiles = createProviderProfiles({
    root,
    platform: 'linux',
    findCli: () => '/bin/codex',
    runCli: async (argv, env) => {
      const home = env.CODEX_HOME!
      calls.push(argv[1]!)
      if (argv[1] === 'login') {
        await hold.login
        mkdirSync(home, { recursive: true })
        writeFileSync(
          join(home, 'auth.json'),
          JSON.stringify({ tokens: { access_token: ['fake', 'token'].join('-') } })
        )
      } else await hold.logout
      return 0
    },
  })
  return { calls, hold, profiles, root }
}

describe('removing a provider account', () => {
  test('nothing starts under it while its tool is still signing out', async () => {
    const { hold, profiles, root } = codexAccounts()
    const { id } = await profiles.add({ family: 'codex', label: 'Work' })
    await profiles.signIn(id)
    const signedOut = Promise.withResolvers<void>()
    hold.logout = signedOut.promise
    const removal = profiles.remove(id)
    await expect(profiles.launchEnv(id, 'codex')).rejects.toMatchObject({ code: 'invalid_state' })
    await expect(profiles.signIn(id)).rejects.toMatchObject({ code: 'invalid_state' })
    signedOut.resolve()
    await removal
    expect(existsSync(join(root, id))).toBe(false)
  })

  test('a browser sign-in that finishes after the removal leaves no sign-in on disk', async () => {
    const { calls, hold, profiles, root } = codexAccounts()
    const { id } = await profiles.add({ family: 'codex', label: 'Work' })
    const approved = Promise.withResolvers<void>()
    hold.login = approved.promise
    const signIn = profiles.signIn(id)
    await profiles.remove(id)
    approved.resolve()
    await expect(signIn).rejects.toMatchObject({ code: 'not_found' })
    expect(calls).toEqual(['login', 'logout'])
    expect(existsSync(join(root, id))).toBe(false)
  })
})

test('a list that cannot be read refuses a new account instead of dropping the others', async () => {
  const { profiles, root } = codexAccounts()
  await profiles.add({ family: 'codex', label: 'Work' })
  const store = join(root, 'profiles.json')
  truncateSync(store, 40)
  const damaged = readFileSync(store, 'utf8')
  await expect(profiles.add({ family: 'codex', label: 'Home' })).rejects.toMatchObject({
    code: 'corrupt_state',
  })
  expect(readFileSync(store, 'utf8')).toBe(damaged)
  expect(profiles.sources()).toEqual([])
})

describe('a browser sign-in left open', () => {
  /** A tool that waits on the browser until it is ended, and what is still open. */
  function waitingAccounts() {
    const root = join(mkdtempSync(join(tmpdir(), 'adea-profile-open-')), 'provider-profiles')
    scratch.push(join(root, '..'))
    const open: string[] = []
    const profiles = createProviderProfiles({
      root,
      platform: 'linux',
      findCli: () => '/bin/codex',
      runCli: (_argv, env, _timeoutMs, signal) => {
        const home = env.CODEX_HOME!
        open.push(home)
        return new Promise((resolve) =>
          signal!.addEventListener('abort', () => {
            open.splice(open.indexOf(home), 1)
            resolve(143)
          })
        )
      },
    })
    return { open, profiles, root }
  }

  test('is ended by Cancel, which is not a failure', async () => {
    const { open, profiles } = waitingAccounts()
    const { id } = await profiles.add({ family: 'codex', label: 'Work' })
    const signIn = profiles.signIn(id)
    await Bun.sleep(0)
    expect(open).toHaveLength(1)
    profiles.cancelSignIn('another')
    expect(open).toHaveLength(1)
    profiles.cancelSignIn(id)
    expect(await signIn).toMatchObject({ id, signedIn: false })
    expect(open).toEqual([])
  })

  test('is ended by the next sign-in, which starts only once its callback port is free', async () => {
    const { open, profiles, root } = waitingAccounts()
    const first = await profiles.add({ family: 'codex', label: 'Work' })
    const second = await profiles.add({ family: 'codex', label: 'Personal' })
    const abandoned = profiles.signIn(first.id)
    await Bun.sleep(0)
    const next = profiles.signIn(second.id)
    expect(await abandoned).toMatchObject({ signedIn: false })
    await Bun.sleep(0)
    expect(open).toEqual([join(root, second.id)])
    profiles.cancelSignIn(second.id)
    await next
  })
})

test('a sign-in the person gave up on is refused, and the account stays signed out', async () => {
  const root = join(mkdtempSync(join(tmpdir(), 'adea-profile-refused-')), 'provider-profiles')
  scratch.push(join(root, '..'))
  const profiles = createProviderProfiles({
    root,
    platform: 'linux',
    findCli: (family) => `/bin/${family}`,
    runCli: async () => 1,
    runAcpSignIn: async () => 1,
  })
  for (const family of ['codex', 'claude-code', 'gemini']) {
    const { id } = await profiles.add({ family, label: family })
    await expect(profiles.signIn(id)).rejects.toMatchObject({ code: 'auth_required' })
    expect(await profiles.signedIn(id)).toBe(false)
  }
})
