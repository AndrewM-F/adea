// The Windows credential handoff, as far as it can be proved without Windows: neither script nor
// either command line carries the secret, every interpolated value is validated or quoted, the
// secret reaches the helper once and only over stdin, and each failure ends the helper and refuses.
// The user-only DACL itself exists only on Windows; that run is a release check.
import { describe, expect, test } from 'bun:test'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'

import {
  defaultPowerShell,
  encodePowerShell,
  launcherScript,
  newPipeName,
  powershellLiteral,
  prepareWindowsCredentialLaunch,
  serverScript,
} from '../shell/src/dev-runtime/terminal/launch-credential-windows'

const SECRET = 'sk-test-ünï-🔑-0123456789'
const decode = (encoded: string) => Buffer.from(encoded, 'base64').toString('utf16le')

describe('PowerShell text', () => {
  test('quotes every character PowerShell treats as a single quote', () => {
    expect(powershellLiteral("C:\\Program Files\\it's")).toBe("'C:\\Program Files\\it''s'")
    expect(powershellLiteral('a\u2018b\u2019c\u201Ad\u201Be')).toBe(
      "'a\u2018\u2018b\u2019\u2019c\u201A\u201Ad\u201B\u201Be'"
    )
    // An injection attempt stays inside one literal.
    expect(powershellLiteral("x'; calc; '")).toBe("'x''; calc; '''")
  })

  test('refuses control characters', () => {
    for (const bad of ['a\nb', 'a\rb', 'a\0b', 'a\tb', 'a\u007fb'])
      expect(() => powershellLiteral(bad)).toThrow('control character')
  })

  test('encoded command round-trips UTF-16LE base64', () => {
    expect(decode(encodePowerShell("'é' + 1"))).toBe("'é' + 1")
  })

  test('the default shell is the Windows PowerShell 5.1 under SystemRoot', () => {
    expect(defaultPowerShell({ SystemRoot: 'D:\\Win' })).toBe(
      'D:\\Win\\System32\\WindowsPowerShell\\v1.0\\powershell.exe'
    )
    expect(defaultPowerShell({})).toBe(
      'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe'
    )
  })
})

describe('the scripts', () => {
  const pipeName = newPipeName()

  test('the helper limits the pipe to the current user, one instance, and says ready after creating it', () => {
    const script = serverScript(pipeName)
    expect(script).toContain('[System.Security.Principal.WindowsIdentity]::GetCurrent().User')
    expect(script).toContain("PipeAccessRule($me, 'FullControl', 'Allow')")
    // Exactly one rule, and nobody else is named.
    expect(script.match(/AddAccessRule/g)).toHaveLength(1)
    expect(script).not.toMatch(
      /Everyone|WellKnownSidType|BuiltinUsers|AuthenticatedUser|'S-1-1-0'/i
    )
    expect(script).toContain("'Out', 1, 'Byte', 'None', 0, 0, $acl")
    expect(script).toContain("'CurrentUserOnly'")
    expect(script.indexOf('NamedPipeServerStream')).toBeLessThan(
      script.indexOf("WriteLine('ready')")
    )
    expect(script.indexOf("WriteLine('ready')")).toBeLessThan(script.indexOf('ReadLine()'))
    // A pipe that fails to be created, or a missing secret, ends the helper without serving.
    expect(script).toContain("$ErrorActionPreference = 'Stop'")
    expect(script).toContain('exit 1')
  })

  test('the helper sends the line it was given, newline-terminated, once', () => {
    const script = serverScript(pipeName)
    expect(script.match(/WaitForConnection/g)).toHaveLength(1)
    expect(script).toContain('$line + "`n"')
    expect(script.match(/\.Write\(/g)).toHaveLength(1)
  })

  test('the launcher reads the pipe, sets the variable for its process only, drops it, then runs the harness', () => {
    const script = launcherScript({
      pipeName,
      envKey: 'OPENAI_API_KEY',
      executable: "C:\\Users\\o'brien\\bin\\codex.exe",
    })
    const order = [
      'NamedPipeClientStream',
      '.ReadLine()',
      'FromBase64String',
      "SetEnvironmentVariable('OPENAI_API_KEY', $value, 'Process')",
      '$value = $null',
      "& 'C:\\Users\\o''brien\\bin\\codex.exe'",
      'exit $LASTEXITCODE',
    ].map((needle) => {
      expect(script).toContain(needle)
      return script.indexOf(needle)
    })
    expect(order).toEqual(order.toSorted((a, b) => a - b))
    // A secret that never arrives ends it before the harness runs.
    expect(script.indexOf('exit 1')).toBeLessThan(script.indexOf("& '"))
  })

  test('refuses a bad pipe name or environment key', () => {
    expect(() => serverScript("x'; calc; '")).toThrow('pipe name')
    expect(() => launcherScript({ pipeName: 'plain', envKey: 'A', executable: 'x' })).toThrow(
      'pipe name'
    )
    for (const envKey of ['lower', '1A', 'A B', "A'", ''])
      expect(() => launcherScript({ pipeName, envKey, executable: 'x' })).toThrow('environment key')
  })
})

type Fake = {
  child: ReturnType<typeof helper>['child']
  written: string[]
  killed: () => boolean
  say: (text: string) => void
  exit: (code: number) => void
}

/** Waits until the launcher has written its whole secret line to the helper's stdin. */
async function secretLineWritten(fake: { written: string[] }): Promise<void> {
  const deadline = Date.now() + 2_000
  while (!fake.written.join('').endsWith('\n')) {
    if (Date.now() > deadline) throw new Error('timed out waiting for the secret line')
    await new Promise((resolve) => setTimeout(resolve, 1))
  }
}

function helper() {
  const events = new EventEmitter()
  const stdout = new PassThrough()
  const stdin = new PassThrough()
  const written: string[] = []
  stdin.on('data', (chunk) => written.push(chunk.toString()))
  let killed = false
  const child = Object.assign(events, {
    stdin,
    stdout,
    kill: () => {
      killed = true
      events.emit('exit', null)
      return true
    },
  }) as unknown as import('node:child_process').ChildProcessByStdio<
    import('node:stream').Writable,
    import('node:stream').Readable,
    null
  >
  const fake: Fake = {
    child,
    written,
    killed: () => killed,
    say: (text) => stdout.write(text),
    exit: (code) => events.emit('exit', code),
  }
  return fake as Fake & { child: typeof child }
}

describe('the handoff', () => {
  test('starts the helper from an encoded script, waits for ready, and keeps the secret off every command line', async () => {
    const fake = helper()
    const calls: { command: string; args: readonly string[] }[] = []
    const pending = prepareWindowsCredentialLaunch({
      envKey: 'ANTHROPIC_API_KEY',
      executable: 'C:\\bin\\claude.exe',
      powershell: 'C:\\ps\\powershell.exe',
      spawnHelper: (command, args) => {
        calls.push({ command, args })
        return fake.child
      },
    })
    fake.say('ready\r\n')
    const launch = await pending

    expect(calls).toHaveLength(1)
    expect(calls[0]!.command).toBe('C:\\ps\\powershell.exe')
    expect(calls[0]!.args.slice(0, 4)).toEqual([
      '-NoLogo',
      '-NoProfile',
      '-NonInteractive',
      '-EncodedCommand',
    ])
    expect(launch.argv.slice(0, 5)).toEqual([
      'C:\\ps\\powershell.exe',
      '-NoLogo',
      '-NoProfile',
      '-NonInteractive',
      '-EncodedCommand',
    ])
    const helperScript = decode(calls[0]!.args[4]!)
    const launcher = decode(launch.argv[5]!)
    const pipeName = /adea-launch-[0-9a-f-]{36}/.exec(helperScript)![0]
    expect(launcher).toContain(pipeName)
    expect(launcher).toContain("& 'C:\\bin\\claude.exe'")
    for (const text of [...calls[0]!.args, ...launch.argv, helperScript, launcher])
      expect(text).not.toContain(SECRET)
    expect(fake.written).toEqual([])
  })

  test('delivers the secret once, over the helper stdin, as one ASCII base64 line', async () => {
    const fake = helper()
    const pending = prepareWindowsCredentialLaunch({
      envKey: 'OPENAI_API_KEY',
      executable: 'C:\\bin\\codex.exe',
      spawnHelper: () => fake.child,
    })
    fake.say('ready\n')
    const launch = await pending
    const delivered = launch.deliver(SECRET)
    await secretLineWritten(fake)
    fake.exit(0)
    await delivered

    const line = fake.written.join('')
    expect(line.endsWith('\n')).toBe(true)
    expect(line.trim()).toMatch(/^[A-Za-z0-9+/=]+$/)
    expect(Buffer.from(line.trim(), 'base64').toString('utf8')).toBe(SECRET)
    expect(fake.killed()).toBe(false)
  })

  test('refuses and ends the helper when no launcher reads the secret in time', async () => {
    const fake = helper()
    const pending = prepareWindowsCredentialLaunch({
      envKey: 'OPENAI_API_KEY',
      executable: 'C:\\bin\\codex.exe',
      timeoutMs: 40,
      spawnHelper: () => fake.child,
    })
    fake.say('ready\n')
    const launch = await pending
    await expect(launch.deliver(SECRET)).rejects.toThrow('did not read its credential')
    expect(fake.killed()).toBe(true)
  })

  test('refuses when the helper ends without serving', async () => {
    const fake = helper()
    const pending = prepareWindowsCredentialLaunch({
      envKey: 'OPENAI_API_KEY',
      executable: 'C:\\bin\\codex.exe',
      spawnHelper: () => fake.child,
    })
    fake.say('ready\n')
    const launch = await pending
    const delivered = launch.deliver(SECRET)
    await secretLineWritten(fake)
    fake.exit(1)
    await expect(delivered).rejects.toThrow('did not read its credential')
  })

  test('refuses when the pipe cannot be created: the helper exits before ready, or never answers', async () => {
    const early = helper()
    const failing = prepareWindowsCredentialLaunch({
      envKey: 'OPENAI_API_KEY',
      executable: 'C:\\bin\\codex.exe',
      spawnHelper: () => early.child,
    })
    early.exit(1)
    await expect(failing).rejects.toThrow('could not create the credential pipe')

    const silent = helper()
    await expect(
      prepareWindowsCredentialLaunch({
        envKey: 'OPENAI_API_KEY',
        executable: 'C:\\bin\\codex.exe',
        timeoutMs: 30,
        spawnHelper: () => silent.child,
      })
    ).rejects.toThrow('could not create the credential pipe')
    expect(silent.killed()).toBe(true)
  })

  test('a missing PowerShell is a refusal, not a crash', async () => {
    const fake = helper()
    const pending = prepareWindowsCredentialLaunch({
      envKey: 'OPENAI_API_KEY',
      executable: 'C:\\bin\\codex.exe',
      spawnHelper: () => fake.child,
    })
    fake.child.emit('error', new Error('ENOENT'))
    await expect(pending).rejects.toThrow('could not create the credential pipe')
  })

  test('discard ends a helper that is still waiting', async () => {
    const fake = helper()
    const pending = prepareWindowsCredentialLaunch({
      envKey: 'OPENAI_API_KEY',
      executable: 'C:\\bin\\codex.exe',
      spawnHelper: () => fake.child,
    })
    fake.say('ready\n')
    const launch = await pending
    launch.discard()
    expect(fake.killed()).toBe(true)
    launch.discard()
  })
})
