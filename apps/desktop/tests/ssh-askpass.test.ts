// The askpass helper ssh runs for Core's dials, without ssh: the helper is run the way ssh runs it
// (one argument, the question; no terminal) and answered the way Settings answers it.
// machines.test.ts runs the same helper under a real ssh and Herdr Core.
import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync, statSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { askpassKind, createSshAskpass, type SshAskpass } from '../shell/src/herdr-core/askpass'

const opened: SshAskpass[] = []
const dirs: string[] = []

afterEach(() => {
  for (const askpass of opened.splice(0)) askpass.close()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function open(options: { timeoutMs?: number; platform?: NodeJS.Platform } = {}) {
  // Short on purpose: macOS's per-user temp path leaves no room for a login socket.
  const dir = mkdtempSync(join(process.platform === 'win32' ? tmpdir() : '/tmp', 'adea-ap-'))
  dirs.push(dir)
  const askpass = createSshAskpass({
    dir,
    session: 'adea-unit',
    runtime: process.execPath,
    home: dir,
    ...options,
  })
  opened.push(askpass)
  return { askpass, dir, helper: join(dir, 'askpass-adea-unit') }
}

/** Runs the helper as ssh would: the question as its one argument, its answer on stdout. */
function ask(helper: string, prompt: string, env: Record<string, string> = {}) {
  const child = Bun.spawn([helper, prompt], {
    env: { PATH: process.env.PATH ?? '/usr/bin:/bin', ADEA_ASKPASS_MACHINE: 'studio', ...env },
    stdout: 'pipe',
    stderr: 'pipe',
    stdin: 'ignore',
  })
  return (async () => ({
    code: await child.exited,
    stdout: await new Response(child.stdout).text(),
  }))()
}

async function waitingFor(askpass: SshAskpass) {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    const question = askpass.pending()[0]
    if (question) return question
    await Bun.sleep(25)
  }
  throw new Error('nothing asked')
}

const unixOnly = process.platform === 'win32' ? test.skip : test

describe('ssh askpass', () => {
  test('tells a password, a key passphrase and a one-time code apart', () => {
    expect(askpassKind("root@studio's password: ")).toBe('password')
    expect(askpassKind("Enter passphrase for key '/home/me/.ssh/id_ed25519': ")).toBe('passphrase')
    expect(askpassKind('Verification code: ')).toBe('code')
  })

  unixOnly('starts ssh under env with the helper, only for a machine name', () => {
    const { askpass, helper } = open()
    expect(askpass.launcher('studio')).toEqual([
      '/usr/bin/env',
      `SSH_ASKPASS=${helper}`,
      'SSH_ASKPASS_REQUIRE=force',
      'ADEA_ASKPASS_MACHINE=studio',
    ])
    expect(askpass.launcher('studio; rm -rf ~')).toEqual([])
    expect(askpass.sshOptions()).toContain('ControlMaster=auto')
  })

  unixOnly('does not share a login between profiles in the same SSH directory', () => {
    const { askpass: first, dir } = open()
    const second = createSshAskpass({
      dir,
      session: 'adea-other',
      runtime: process.execPath,
      home: dir,
    })
    opened.push(second)
    const controlPath = (session: SshAskpass) =>
      session.sshOptions().find((option) => option.startsWith('ControlPath='))
    expect(controlPath(first)).toMatch(/^ControlPath=.*%C$/)
    expect(controlPath(second)).toMatch(/^ControlPath=.*%C$/)
    expect(controlPath(second)).not.toBe(controlPath(first))
  })

  unixOnly('a deep SSH directory keeps its login socket in a short private one at home', () => {
    const { dir } = open()
    const home = mkdtempSync(join('/tmp', 'adea-home-'))
    dirs.push(home)
    const askpass = createSshAskpass({
      dir: join(dir, 'nested-profile-directory-for-a-long-but-safe-helper-path'),
      session: 'adea-long',
      runtime: process.execPath,
      home,
    })
    opened.push(askpass)
    const option = askpass.sshOptions().find((entry) => entry.startsWith('ControlPath='))
    expect(option?.startsWith(`ControlPath=${join(home, '.adea', 'ssh', 'cm-')}`)).toBe(true)
    expect(statSync(join(home, '.adea', 'ssh')).mode & 0o777).toBe(0o700)
  })

  unixOnly('disables connection reuse when no private socket path can fit', () => {
    const { dir } = open()
    const deep = join(dir, 'nested-profile-directory-for-a-long-but-safe-helper-path')
    const askpass = createSshAskpass({
      dir: deep,
      session: 'adea-long',
      runtime: process.execPath,
      home: deep,
    })
    opened.push(askpass)
    expect(askpass.launcher('studio')).not.toEqual([])
    expect(askpass.sshOptions()).toEqual(['-o', 'ControlMaster=no', '-o', 'ControlPath=none'])
  })

  unixOnly('a socket directory that is a link elsewhere is not used', () => {
    const { dir } = open()
    const elsewhere = mkdtempSync(join('/tmp', 'adea-elsewhere-'))
    dirs.push(elsewhere)
    const linked = join(dir, 'linked')
    symlinkSync(elsewhere, linked)
    const askpass = createSshAskpass({
      dir: linked,
      session: 'adea-linked',
      runtime: process.execPath,
      home: linked,
    })
    opened.push(askpass)
    expect(askpass.sshOptions()).toEqual(['-o', 'ControlMaster=no', '-o', 'ControlPath=none'])
  })

  test('Windows keeps batch mode: no launcher and no shared login', () => {
    const { askpass } = open({ platform: 'win32' })
    expect(askpass.launcher('studio')).toEqual([])
    expect(askpass.sshOptions()).toEqual([])
  })

  unixOnly('the question waits for the person, and the answer goes to that ssh only', async () => {
    const { askpass, helper } = open()
    const changes: number[] = []
    askpass.onChange(() => changes.push(askpass.pending().length))
    const answered = ask(helper, "root@studio's password: ")
    const question = await waitingFor(askpass)
    expect(question).toMatchObject({
      machine: 'studio',
      kind: 'password',
      prompt: "root@studio's password:",
    })
    expect(JSON.stringify(question)).not.toContain('hunter2')
    expect(askpass.answer(question.id, 'hunter2')).toBe(true)
    expect(await answered).toEqual({ code: 0, stdout: 'hunter2\n' })
    expect(askpass.pending()).toEqual([])
    expect(changes).toEqual([1, 0])
    // The helper on disk holds the way to ask, never an answer.
    expect(readFileSync(`${helper}.mjs`, 'utf8')).not.toContain('hunter2')
  })

  unixOnly('a cancel or no answer in time fails ssh, as batch mode did', async () => {
    const { askpass, helper } = open({ timeoutMs: 300 })
    const cancelled = ask(helper, 'Password: ')
    askpass.answer((await waitingFor(askpass)).id, undefined)
    expect(await cancelled).toEqual({ code: 1, stdout: '' })
    const unanswered = ask(helper, 'Password: ')
    await waitingFor(askpass)
    expect(await unanswered).toEqual({ code: 1, stdout: '' })
    expect(askpass.pending()).toEqual([])
  })

  unixOnly('a yes/no confirmation is refused and a notice needs nothing', async () => {
    const { askpass, helper } = open()
    expect(await ask(helper, 'Allow use of key?', { SSH_ASKPASS_PROMPT: 'confirm' })).toMatchObject(
      { code: 1 }
    )
    expect(
      await ask(helper, 'Confirm user presence for key', { SSH_ASKPASS_PROMPT: 'none' })
    ).toMatchObject({ code: 0, stdout: '' })
    expect(askpass.pending()).toEqual([])
  })

  unixOnly(
    'only the helper reaches it: no token, a web page or a bad machine is refused',
    async () => {
      const { askpass, helper } = open()
      const port = Number(/127\.0\.0\.1:(\d+)/.exec(readFileSync(`${helper}.mjs`, 'utf8'))![1])
      const token = /Bearer ([A-Za-z0-9_-]+)/.exec(readFileSync(`${helper}.mjs`, 'utf8'))![1]!
      const post = (headers: Record<string, string>, body: unknown) =>
        fetch(`http://127.0.0.1:${port}/askpass`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', ...headers },
          body: JSON.stringify(body),
        }).then((reply) => reply.status)
      const question = { machine: 'studio', prompt: 'Password: ' }
      expect(await post({}, question)).toBe(403)
      expect(await post({ authorization: 'Bearer wrong' }, question)).toBe(403)
      expect(
        await post({ authorization: `Bearer ${token}`, origin: 'https://example.com' }, question)
      ).toBe(403)
      expect(
        await post({ authorization: `Bearer ${token}` }, { machine: '../x', prompt: 'Password: ' })
      ).toBe(400)
      expect(askpass.pending()).toEqual([])
    }
  )

  unixOnly('closing the app ends every waiting question', async () => {
    const { askpass, helper } = open()
    const waiting = ask(helper, 'Password: ')
    await waitingFor(askpass)
    askpass.close()
    expect((await waiting).code).toBe(1)
  })

  unixOnly('a question is shown as printable text and an answer is one line', async () => {
    const { askpass, helper } = open()
    const answered = ask(helper, '\u001b[31mPassword:\u0007 ')
    const question = await waitingFor(askpass)
    expect(question.prompt).toBe('[31mPassword:')
    expect(() => askpass.answer(question.id, 'a\nb')).toThrow()
    askpass.answer(question.id, undefined)
    await answered
  })
})
