// A real OpenSSH server for tests: a private sshd on a loopback port, its own
// host key and one test user key, and a ForceCommand that gives every login a
// private HOME, so a "remote machine" never touches the developer's real home
// (the copy of Core that `--install` puts on a machine lands in that tree).
// Nothing here is a stand-in for ssh; when no sshd binary exists the caller
// skips and says so.
import { spawnSync } from 'node:child_process'
import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { connect, createServer } from 'node:net'
import { join } from 'node:path'

// @ts-expect-error the staging script is plain ESM without declarations
import { socketSafeTempBase } from '../../scripts/herdr-core.mjs'

export type TestSshd = {
  port: number
  user: string
  /** Absolute path of the private test key (whitespace-free). */
  identityFile: string
  /** The login HOME every session on this server sees. */
  remoteHome: string
  /** `ssh-keygen -lf` of the server's host key, e.g. `SHA256:...`. */
  hostKeyFingerprint: string
  /** The server's host key as a known_hosts key part: `ssh-ed25519 AAAA...`. */
  hostKeyLine: string
  root: string
  /** Stops accepting connections but keeps the tree, so `resume` brings the same server back. */
  pause(): Promise<void>
  resume(): Promise<void>
  stop(): Promise<void>
}

export function sshdBinary(): string | undefined {
  for (const candidate of ['/usr/sbin/sshd', '/usr/local/sbin/sshd', '/usr/bin/sshd']) {
    if (existsSync(candidate)) return candidate
  }
  return undefined
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer()
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      server.close(() => {
        if (address && typeof address === 'object') resolve(address.port)
        else reject(new Error('no port'))
      })
    })
  })
}

function run(argv: string[]): string {
  const result = spawnSync(argv[0]!, argv.slice(1), { encoding: 'utf8' })
  if (result.status !== 0) throw new Error(`${argv.join(' ')} failed: ${result.stderr}`)
  return result.stdout
}

export async function startTestSshd(): Promise<TestSshd> {
  const binary = sshdBinary()
  if (!binary) throw new Error('sshd is not installed')
  const root = mkdtempSync(join(socketSafeTempBase() as string, 'sshd-'))
  try {
    return await startInRoot(binary, root)
  } catch (error) {
    // A fixture that fails to start leaves nothing behind under the shared /tmp base.
    rmSync(root, { recursive: true, force: true })
    throw error
  }
}

async function startInRoot(binary: string, root: string): Promise<TestSshd> {
  chmodSync(root, 0o755)
  const remoteHome = join(root, 'home')
  mkdirSync(join(remoteHome, 'run'), { recursive: true, mode: 0o700 })
  // The remote starts without Core even when the test host has a system-wide
  // installation. Keep real system tools available, but expose Core only
  // after the test installs it in the private remote home.
  const toolPath = join(root, 'system-bin')
  mkdirSync(toolPath)
  const names = new Set<string>()
  for (const directory of ['/usr/bin', '/bin']) {
    for (const name of readdirSync(directory)) {
      if (name === 'herdr-core' || name === 'hc' || names.has(name)) continue
      names.add(name)
      symlinkSync(join(directory, name), join(toolPath, name))
    }
  }
  const hostKey = join(root, 'host')
  const identityFile = join(root, 'user')
  run(['ssh-keygen', '-q', '-t', 'ed25519', '-N', '', '-f', hostKey])
  run(['ssh-keygen', '-q', '-t', 'ed25519', '-N', '', '-f', identityFile])
  const authorized = join(root, 'authorized_keys')
  writeFileSync(authorized, readFileSync(`${identityFile}.pub`), { mode: 0o600 })
  const port = await freePort()
  const user = run(['id', '-un']).trim()
  const config = join(root, 'sshd_config')
  writeFileSync(
    config,
    [
      `Port ${port}`,
      'ListenAddress 127.0.0.1',
      `HostKey ${hostKey}`,
      `PidFile ${join(root, 'sshd.pid')}`,
      `AuthorizedKeysFile ${authorized}`,
      'PasswordAuthentication no',
      'KbdInteractiveAuthentication no',
      'PermitRootLogin yes',
      'UsePAM no',
      'StrictModes no',
      `ForceCommand env HOME=${remoteHome} XDG_STATE_HOME=${remoteHome}/state XDG_CONFIG_HOME=${remoteHome}/config XDG_RUNTIME_DIR=${remoteHome}/run PATH=${remoteHome}/.local/bin:${toolPath} /bin/sh -c "$SSH_ORIGINAL_COMMAND"`,
    ].join('\n') + '\n'
  )
  // These cases intentionally submit bad keys and cancel authentication.
  // Newer OpenSSH otherwise rate-limits later cases sharing 127.0.0.1. Older
  // sshd versions lack this setting, so add it only when the binary accepts it.
  if (
    spawnSync(binary, ['-T', '-f', config, '-o', 'PerSourcePenalties=no'], {
      stdio: 'ignore',
    }).status === 0
  )
    appendFileSync(config, 'PerSourcePenalties no\n')
  const fingerprint = run(['ssh-keygen', '-lf', `${hostKey}.pub`]).split(/\s+/)[1]!
  const publicKey = readFileSync(`${hostKey}.pub`, 'utf8').trim().split(/\s+/)
  let running = false
  const listening = (): Promise<boolean> =>
    new Promise((resolve) => {
      const socket = connect({ port, host: '127.0.0.1' })
      socket.once('connect', () => {
        socket.destroy()
        resolve(true)
      })
      socket.once('error', () => resolve(false))
    })
  const handle: TestSshd = {
    port,
    user,
    identityFile,
    remoteHome,
    hostKeyFingerprint: fingerprint,
    hostKeyLine: `${publicKey[0]} ${publicKey[1]}`,
    root,
    async resume() {
      if (running) return
      // OpenSSH's privilege-separation directory; macOS has none to make.
      if (process.platform === 'linux') mkdirSync('/run/sshd', { recursive: true })
      run([binary, '-f', config, '-E', join(root, 'sshd.log')])
      running = true
      for (let attempt = 0; attempt < 100 && !(await listening()); attempt += 1) await Bun.sleep(30)
    },
    async pause() {
      if (!running) return
      try {
        const listener = Number(readFileSync(join(root, 'sshd.pid'), 'utf8'))
        // Sessions are the listener's children and outlive it; a machine that goes away takes them too.
        spawnSync('pkill', ['-TERM', '-P', String(listener)])
        process.kill(listener, 'SIGTERM')
      } catch {
        /* already gone */
      }
      running = false
      for (let attempt = 0; attempt < 100 && (await listening()); attempt += 1) await Bun.sleep(30)
    },
    async stop() {
      await handle.pause()
      // A Core the tests installed on this "machine" daemonizes under its home and outlives the
      // sessions that started it; stopping the machine stops what runs from its home.
      spawnSync('pkill', ['-TERM', '-f', remoteHome])
      rmSync(root, { recursive: true, force: true })
    },
  }
  await handle.resume()
  return handle
}
