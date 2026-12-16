// Setting Adea up on an SSH machine over its SSH connection (herdr-core/machine-adea.ts): every
// step is a fixed argv, the person's input never reaches a command line, and each failure is one
// typed refusal the window can show with Retry.
import { describe, expect, test } from 'bun:test'

import {
  CHECK_SCRIPT,
  INSTALL_SCRIPT,
  RUN_ADEA_SCRIPT,
  authorizeUrlFrom,
  createMachineAdea,
  isReturnLink,
  MachineAdeaError,
  pairInviteFrom,
  parseCheck,
  parseStatus,
} from '../shell/src/herdr-core/machine-adea'
import { CoreError } from '../shell/src/herdr-core/connection'
import { registerMachineAdeaRuntime } from '../shell/src/dev-runtime/machines/adea-register'
import { formatDirectPairInvite } from '../../../packages/types/src/direct-pair'
import type { DevCommand, DirectMachine } from '../../../packages/types/src/dev-runtime'

type Run = Readonly<{ argv: readonly string[]; input?: string; timeoutSeconds?: number }>
type Answer = Partial<Readonly<{ code: number; stdout: string; stderr: string }>>

const WORKSPACE = '11111111-2222-4333-8444-555555555555'
const AUTHORIZE = 'https://adea.dev/api/auth/desktop/authorize?state=s&nonce=n'
const INVITE = formatDirectPairInvite({ code: 'ABCDE-FGHJK', addresses: ['100.64.0.2:7443'] })

/** A fake Core: answers each exec by the adea subcommand (or the script) it runs. */
function fakeMachines(
  answer: (run: Run, adea: readonly string[] | undefined) => Answer | Promise<Answer>,
  coreId?: () => string
) {
  const runs: Run[] = []
  return {
    runs,
    machines: {
      async list() {
        return [
          {
            name: 'box',
            hostname: 'box',
            state: 'connected',
            version: '1',
            temporary: false,
            ...(coreId ? { coreId: coreId() } : {}),
          },
        ]
      },
      async exec(_name: string, run: Run) {
        runs.push(run)
        const adea = run.argv[2] === RUN_ADEA_SCRIPT ? run.argv.slice(4) : undefined
        const reply = await answer(run, adea)
        return {
          code: reply.code ?? 0,
          signal: null,
          timedOut: false,
          truncated: false,
          stdout: reply.stdout ?? '',
          stderr: reply.stderr ?? '',
          ms: 1,
        }
      },
    } as never,
  }
}

const linux = (run: Run, args: readonly string[] | undefined): Answer | undefined => {
  if (run.argv[2] === CHECK_SCRIPT)
    return { stdout: 'OS Linux\nADEA /home/a/.local/bin/adea\nVERSION 0.158.0\n' }
  if (args?.includes('status')) return { stdout: '{"version":"0.158.0","serve":"running"}\n' }
  return undefined
}

describe('the scripts and what is read back', () => {
  test('the machine check reads the OS and the installed adea', () => {
    expect(parseCheck('OS Darwin\nADEA /usr/local/bin/adea\nVERSION 0.158.0\n')).toEqual({
      os: 'macos',
      adea: '/usr/local/bin/adea',
      version: '0.158.0',
    })
    expect(parseCheck('OS Linux\n')).toEqual({ os: 'linux' })
    expect(parseCheck('OS MINGW64_NT\n').os).toBe('other')
  })

  test('only a sign-in page is passed on, and only a return link is sent back', () => {
    expect(authorizeUrlFrom(`{"authorizeUrl":"${AUTHORIZE}"}\n`)).toBe(AUTHORIZE)
    expect(authorizeUrlFrom('{"authorizeUrl":"https://evil.example/phish"}')).toBeUndefined()
    expect(authorizeUrlFrom('{"authorizeUrl":"javascript:alert(1)"}')).toBeUndefined()
    expect(isReturnLink('adea://auth/callback?code=c&nonce=n&state=s')).toBe(true)
    expect(isReturnLink('adea://auth/callback?code=c\nrm -rf ~')).toBe(false)
    expect(isReturnLink('https://adea.dev/x')).toBe(false)
  })

  test('the pairing invite and the serve state are read from adea output', () => {
    expect(pairInviteFrom(`Pairing code: ABCDE-FGHJK\n${INVITE}\n`)).toBe(INVITE)
    expect(parseStatus('{"version":"1.2.3","serve":"not running"}')).toEqual({
      version: '1.2.3',
      running: false,
    })
  })

  test('the installer is the official one, downloaded whole before it runs', () => {
    expect(INSTALL_SCRIPT).toContain('https://adea.dev/install.sh -o "$f"')
    expect(INSTALL_SCRIPT).toContain('ADEA_INSTALL="$1"')
    expect(INSTALL_SCRIPT).toContain('case "$1" in server|desktop)')
  })
})

describe('setting Adea up on an SSH machine', () => {
  test('Adea Server with Adea Connect: install, sign in, serve the workspace, then the service', async () => {
    const fake = fakeMachines((run, args) => {
      const known = linux(run, args)
      if (known) return known
      if (args?.includes('--begin')) return { stdout: `{"authorizeUrl":"${AUTHORIZE}"}\n` }
      return {}
    })
    const adea = createMachineAdea({ machines: fake.machines, workspaceId: WORKSPACE })
    expect(await adea.setup({ machine: 'box', step: 'check' })).toEqual({
      machine: 'box',
      step: 'check',
      os: 'linux',
      version: '0.158.0',
    })
    await adea.setup({ machine: 'box', step: 'install', install: 'server' })
    const install = fake.runs.find((run) => run.argv[2] === INSTALL_SCRIPT)!
    expect(install.argv).toEqual(['/bin/sh', '-c', INSTALL_SCRIPT, 'sh', 'server'])

    const signIn = await adea.setup({ machine: 'box', step: 'signIn' })
    expect(signIn.authorizeUrl).toBe(AUTHORIZE)
    const link = 'adea://auth/callback?code=c&nonce=n&state=s'
    await adea.setup({ machine: 'box', step: 'signInFinish', returnLink: link })
    const finish = fake.runs.find((run) => run.argv.includes('--finish'))!
    // The link goes on stdin, never on the command line.
    expect(finish.argv.join(' ')).not.toContain('callback')
    expect(finish.input).toBe(`${link}\n`)
    expect(fake.runs.some((run) => run.argv.slice(4).join(' ').endsWith(`use ${WORKSPACE}`))).toBe(
      true
    )

    const service = await adea.setup({ machine: 'box', step: 'service', connect: 'account' })
    expect(service.note).toBe('Approve box in Your machines when it asks.')
    const installed = fake.runs.find((run) => run.argv.includes('service'))!
    expect(installed.argv.slice(4)).toEqual(['--secret-store', 'file', 'service', 'install'])
    expect(fake.runs.some((run) => run.argv.join(' ') === 'loginctl enable-linger')).toBe(true)
  })

  test('Direct pair: the service listens, and the code read over SSH pairs from here', async () => {
    let pairAsks = 0
    const fake = fakeMachines((run, args) => {
      const known = linux(run, args)
      if (known) return known
      if (args?.includes('pair')) {
        pairAsks += 1
        return pairAsks === 1
          ? { code: 1, stderr: 'adea pair needs adea serve --listen running on this machine' }
          : { stdout: `Pairing code: ABCDE-FGHJK\n${INVITE}\n` }
      }
      return {}
    })
    const paired: string[] = []
    const adea = createMachineAdea({
      machines: fake.machines,
      sleep: async () => {},
      pair: async (invite, name) => {
        paired.push(`${name} ${invite}`)
        return { id: 'direct-1' } as DirectMachine
      },
    })
    await adea.setup({
      machine: 'box',
      step: 'service',
      install: 'server',
      connect: 'direct',
      listen: 'lan',
    })
    expect(fake.runs.find((run) => run.argv.includes('service'))!.argv.slice(4)).toEqual([
      '--secret-store',
      'file',
      'service',
      'install',
      '--listen=lan',
      '--dev-runtime',
    ])
    const done = await adea.setup({ machine: 'box', step: 'pair' })
    expect(done.directId).toBe('direct-1')
    expect(paired).toEqual([`box ${INVITE}`])
    expect(pairAsks).toBe(2)
  })

  test('does not change the service mode for an older direct setup client', async () => {
    const fake = fakeMachines((run, args) => linux(run, args) ?? {})
    const adea = createMachineAdea({ machines: fake.machines })
    await adea.setup({ machine: 'box', step: 'service', connect: 'direct' })
    expect(fake.runs.find((run) => run.argv.includes('service'))!.argv.slice(4)).toEqual([
      '--secret-store',
      'file',
      'service',
      'install',
      '--listen',
    ])
  })

  test.each([false, true])(
    'associates the direct key only when the Core stays the same (%s)',
    async (substituted) => {
      const original = 'a'.repeat(32)
      const key = 'b'.repeat(64)
      let core = original
      const fake = fakeMachines(
        (run, args) => {
          if (!args?.includes('pair')) return linux(run, args) ?? {}
          if (substituted) core = 'c'.repeat(32)
          return { stdout: INVITE + '\n' }
        },
        () => core
      )
      const linked: string[][] = []
      const adea = createMachineAdea({
        machines: fake.machines,
        pair: async () => ({ id: 'direct-1', adeaHostKeySha256: key }) as DirectMachine,
        linkHostKey: (id, digest) => linked.push([id, digest]),
      })
      const requested = adea.setup({ machine: 'box', step: 'pair' })
      if (substituted)
        await expect(requested).rejects.toMatchObject({
          message: 'The SSH host changed during pairing. Reconnect before pairing again.',
        })
      else await expect(requested).resolves.toMatchObject({ directId: 'direct-1' })
      expect(linked).toEqual(substituted ? [] : [[original, key]])
    }
  )

  test('a bad return link is refused before anything runs there', async () => {
    const fake = fakeMachines((run, args) => linux(run, args) ?? {})
    const adea = createMachineAdea({ machines: fake.machines })
    await expect(
      adea.setup({
        machine: 'box',
        step: 'signInFinish',
        returnLink: 'adea://auth/callback?x; reboot',
      })
    ).rejects.toThrow(MachineAdeaError)
    expect(fake.runs.some((run) => run.argv.includes('--finish'))).toBe(false)
  })

  test('a machine without a supported shell is unsupported, and an old adea asks for an update', async () => {
    const unsupported = createMachineAdea({
      machines: fakeMachines(() => ({ code: 127, stderr: 'not found' })).machines,
    })
    await expect(unsupported.setup({ machine: 'box', step: 'check' })).rejects.toMatchObject({
      code: 'unsupported',
    })
    const old = createMachineAdea({
      machines: fakeMachines((run, args) =>
        args?.includes('--begin')
          ? { code: 2, stderr: 'adea login has no --begin option' }
          : (linux(run, args) ?? {})
      ).machines,
    })
    await expect(old.setup({ machine: 'box', step: 'signIn' })).rejects.toMatchObject({
      code: 'needs_update',
    })
  })

  test('Windows x64 uses Core, the official server installer and the stable CLI shim', async () => {
    const fake = fakeMachines((run) => {
      if (run.argv[2] === CHECK_SCRIPT)
        throw new CoreError('spawn_failed', 'cannot start /bin/sh: file not found')
      expect(run.argv.slice(0, 4)).toEqual([
        'powershell.exe',
        '-NoProfile',
        '-NonInteractive',
        '-EncodedCommand',
      ])
      const script = Buffer.from(run.argv[4]!, 'base64').toString('utf16le')
      if (script.includes('OS Windows'))
        return {
          stdout: 'OS Windows\r\nARCH AMD64\r\nADEA C:\\Adea\\adea.cmd\r\nVERSION 0.158.0\r\n',
        }
      if (script.includes("'status'")) return { stdout: '{"serve":"running"}\r\n' }
      if (script.includes("'--finish'")) return { code: 1, stderr: run.input ?? '' }
      return {}
    })
    const setup = createMachineAdea({ machines: fake.machines })
    const script = (run: Run) => Buffer.from(run.argv[4] ?? '', 'base64').toString('utf16le')
    expect(await setup.setup({ machine: 'box', step: 'check' })).toMatchObject({
      os: 'windows',
      arch: 'amd64',
      version: '0.158.0',
    })
    expect(fake.runs.some((run) => script(run).includes('install.ps1'))).toBe(false)
    await expect(
      setup.setup({ machine: 'box', step: 'install', install: 'desktop' })
    ).rejects.toMatchObject({ code: 'unsupported' })
    expect(fake.runs.some((run) => script(run).includes('install.ps1'))).toBe(false)
    await setup.setup({ machine: 'box', step: 'install', install: 'server' })
    const install = fake.runs.find((run) => script(run).includes('https://adea.dev/install.ps1'))!
    expect(install.timeoutSeconds).toBe(600)
    expect(script(install)).toContain("$env:ADEA_INSTALL = 'server'")
    const returnLink = 'adea://auth/callback?code=private'
    await expect(setup.setup({ machine: 'box', step: 'signInFinish', returnLink })).rejects.toThrow(
      'Adea sign-in did not finish.'
    )
    const finish = fake.runs.find((run) => script(run).includes("'--finish'"))!
    expect(finish.input).toBe(`${returnLink}\n`)
    expect(script(finish)).toContain('[Console]::In.ReadToEnd() |')
    expect(script(finish)).not.toContain(returnLink)
    const service = await setup.setup({
      machine: 'box',
      step: 'service',
      connect: 'direct',
      listen: 'lan',
      install: 'server',
    })
    expect(service.note).toContain('signed in')
    const serviceInstall = fake.runs.find((run) => script(run).includes("'--dev-runtime'"))!
    expect(script(serviceInstall)).toContain(
      "'service', 'install', '--listen=lan', '--dev-runtime'"
    )
    expect(await setup.service('box', 'status')).toMatchObject({ installed: true, running: true })
  })

  test('Windows ARM64 and unreachable SSH fail before an installer or fallback can run', async () => {
    const arm = fakeMachines((run) =>
      run.argv[0] === '/bin/sh' ? { code: 127 } : { stdout: 'OS Windows\nARCH ARM64\n' }
    )
    await expect(
      createMachineAdea({ machines: arm.machines }).setup({
        machine: 'box',
        step: 'install',
        install: 'server',
      })
    ).rejects.toMatchObject({ code: 'unsupported' })
    expect(arm.runs).toHaveLength(2)

    const offline = fakeMachines(() => {
      throw new CoreError('unavailable', 'lost the line')
    })
    await expect(
      createMachineAdea({ machines: offline.machines }).setup({ machine: 'box', step: 'check' })
    ).rejects.toThrow('lost the line')
    expect(offline.runs).toHaveLength(1)
  })

  test('an unknown machine is refused', async () => {
    const adea = createMachineAdea({ machines: fakeMachines(() => ({})).machines })
    await expect(adea.setup({ machine: 'other', step: 'check' })).rejects.toMatchObject({
      code: 'invalid',
    })
  })
})

describe('managing Adea over SSH', () => {
  test('a service update excludes setup and service changes until its restart settles', async () => {
    const entered = Promise.withResolvers<void>()
    const restart = Promise.withResolvers<Answer>()
    const fake = fakeMachines((run, args) => {
      if (args?.includes('restart')) {
        entered.resolve()
        return restart.promise
      }
      return linux(run, args) ?? {}
    })
    const adea = createMachineAdea({ machines: fake.machines })
    const updating = adea.service('box', 'update').catch((error: unknown) => error)

    try {
      await Promise.race([
        entered.promise,
        updating.then(() => {
          throw new Error('Expected the update to wait for restart')
        }),
      ])
      await expect(adea.service('box', 'stop')).rejects.toMatchObject({ code: 'busy' })
      await expect(
        adea.setup({ machine: 'box', step: 'service', connect: 'direct' })
      ).rejects.toMatchObject({ code: 'busy' })
      expect(await adea.service('box', 'status')).toMatchObject({ running: true })
      expect(fake.runs.some(({ argv }) => argv.includes('stop') || argv.includes('install'))).toBe(
        false
      )
    } finally {
      restart.resolve({ code: 1, stderr: 'restart failed' })
    }

    expect(await updating).toMatchObject({ code: 'failed', message: 'restart failed' })
    expect(await adea.service('box', 'start')).toMatchObject({ running: true })
  })

  test('start runs adea service start and reads the state back', async () => {
    const fake = fakeMachines((run, args) => linux(run, args) ?? {})
    const adea = createMachineAdea({ machines: fake.machines })
    expect(await adea.service('box', 'start')).toEqual({
      machine: 'box',
      action: 'start',
      installed: true,
      running: true,
      version: '0.158.0',
    })
    expect(fake.runs.some((run) => run.argv.slice(4).join(' ').endsWith('service start'))).toBe(
      true
    )
  })

  test('logs come back as lines; a machine without adea reads as not installed', async () => {
    const fake = fakeMachines((run, args) => {
      if (args?.includes('logs')) return { stdout: 'one\ntwo\n' }
      return linux(run, args) ?? {}
    })
    const adea = createMachineAdea({ machines: fake.machines })
    expect((await adea.service('box', 'logs')).lines).toEqual(['one', 'two'])
    const bare = createMachineAdea({
      machines: fakeMachines((run, args) =>
        run.argv[2] === CHECK_SCRIPT ? { stdout: 'OS Linux\n' } : args ? { code: 127 } : {}
      ).machines,
    })
    expect(await bare.service('box', 'status')).toMatchObject({ installed: false, running: false })
  })
})

describe('the operations', () => {
  const scope = { accountId: 'a', workspaceId: WORKSPACE, runtimeNodeId: 'n' }

  test('a step failure is a typed refusal worth retrying', async () => {
    const providers = new Map<string, (command: DevCommand) => Promise<unknown>>()
    registerMachineAdeaRuntime({
      authority: { registerCommandProvider: (op, handler) => void providers.set(op, handler) },
      scope,
      machines: { list: async () => [] },
      adea: {
        setup: async () => {
          throw new MachineAdeaError('failed', 'curl: (6) Could not resolve host')
        },
        service: async () => {
          throw new MachineAdeaError('needs_update', 'Update Adea on box first')
        },
      },
    })
    expect([...providers.keys()]).toEqual(['dev.machine.adeaSetup', 'dev.machine.adeaService'])
    const command = (body: unknown) => ({ scope, body }) as unknown as DevCommand
    await expect(
      providers.get('dev.machine.adeaSetup')!(
        command({ machine: 'box', step: 'install', install: 'server' })
      )
    ).rejects.toEqual({
      code: 'invalid_state',
      retryable: true,
      message: 'curl: (6) Could not resolve host',
    })
    await expect(
      providers.get('dev.machine.adeaService')!(command({ machine: 'box', action: 'start' }))
    ).rejects.toMatchObject({ code: 'incompatible', retryable: false })
    // A body outside the fixed lists never reaches the machine.
    await expect(
      providers.get('dev.machine.adeaSetup')!(
        command({ machine: 'box', step: 'install', install: 'server; reboot' })
      )
    ).rejects.toBeDefined()
  })
})
