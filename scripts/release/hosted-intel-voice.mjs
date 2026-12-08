// Private Intel lane only. The age identity is read from the step environment and sent to
// the child over stdin; no key file, command-line value, log, output or artifact stores it.
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { appendFile, lstat, mkdir, realpath, rm, writeFile } from 'node:fs/promises'
import { isAbsolute, join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  assertReviewedIntelCapsuleVerifier,
  intelCapsuleVerifier,
} from '../../apps/desktop/scripts/hosted-intel-voice-root.mjs'
import { verifyVendored } from './hosted-desktop-transport.mjs'
import { readDispatch, verifyGitlabAdmission, verifyGitlabTag } from './hosted-desktop-evidence.mjs'

const base = fileURLToPath(new URL('./vendor/hosted-desktop/', import.meta.url))
export const capsuleUrl =
  'https://gitlab.com/api/v4/projects/88672280/packages/generic/desktop-preview-intel/0.4.0/voice-intel.tar.age'
const capsuleLimit = 6 * 1024 * 1024
const sha256 = (value) => createHash('sha256').update(value).digest('hex')

export async function downloadCapsule(url, expected, request = fetch) {
  if (url !== capsuleUrl || !/^[a-f0-9]{64}$/.test(expected ?? ''))
    throw new Error('Missing exact Intel Voice capsule reference and digest')
  const response = await request(url, { redirect: 'error', signal: AbortSignal.timeout(90_000) })
  if (!response.ok || !response.body) throw new Error('Intel Voice ciphertext unavailable')
  const buffers = []
  let length = 0
  for await (const chunk of response.body) {
    length += chunk.length
    if (length > capsuleLimit) throw new Error('Intel Voice ciphertext exceeds its bound')
    buffers.push(chunk)
  }
  const bytes = Buffer.concat(buffers)
  if (!length || sha256(bytes) !== expected)
    throw new Error('Intel Voice ciphertext digest mismatch')
  return bytes
}

async function intelScratch(env, host = process) {
  if (
    env.CI !== 'true' ||
    env.GITHUB_ACTIONS !== 'true' ||
    env.RUNNER_ENVIRONMENT !== 'github-hosted' ||
    env.DESKTOP_PLATFORM !== 'macos-x64' ||
    host.platform !== 'darwin' ||
    host.arch !== 'x64' ||
    !isAbsolute(env.RUNNER_TEMP ?? '')
  )
    throw new Error('Only the disposable native GitHub Intel lane may use the private input')
  return join(await realpath(env.RUNNER_TEMP), 'adea-intel-voice')
}

function runQuiet(command, args, env, input) {
  const result = spawnSync(command, args, {
    input,
    env,
    timeout: 180_000,
    stdio: ['pipe', 'pipe', 'ignore'],
    encoding: 'utf8',
  })
  if (result.error || result.status !== 0) throw new Error('Intel Voice secure preparation failed')
  return result.stdout.trim()
}

async function main(args, env) {
  const root = await intelScratch(env)
  if (args.length === 1 && args[0] === '--cleanup')
    return rm(root, { recursive: true, force: true })
  if (
    args.length ||
    !env.INTEL_VOICE_AGE_IDENTITY ||
    env.INTEL_VOICE_AGE_IDENTITY.length > 16_384 ||
    !isAbsolute(env.GITHUB_ENV ?? '')
  )
    throw new Error('Missing private Intel Voice job binding')
  const identity = readDispatch(env)
  await verifyGitlabTag(identity)
  await verifyGitlabAdmission(identity)
  await verifyVendored()
  assertReviewedIntelCapsuleVerifier()
  process.umask(0o077)
  await mkdir(root, { mode: 0o700 })
  try {
    const childEnv = { ...env }
    delete childEnv.INTEL_VOICE_AGE_IDENTITY
    const ciphertext = join(root, 'voice-intel.tar.age')
    await writeFile(
      ciphertext,
      await downloadCapsule(env.INTEL_VOICE_CAPSULE_URL, env.INTEL_VOICE_CAPSULE_SHA256),
      { flag: 'wx', mode: 0o600 }
    )
    const tools = join(root, 'tools')
    runQuiet(
      'python3',
      [
        '-B',
        join(base, 'hosted_release_envelope.py'),
        'install-age',
        '--pins',
        join(base, 'hosted-release-age.json'),
        '--destination',
        tools,
      ],
      childEnv
    )
    const plain = join(root, 'voice-intel.tar')
    runQuiet(
      join(tools, 'age'),
      ['--decrypt', '--identity', '-', '--output', plain, ciphertext],
      childEnv,
      Buffer.from(env.INTEL_VOICE_AGE_IDENTITY + '\n')
    )
    const verified = await realpath(
      runQuiet('python3', ['-B', fileURLToPath(intelCapsuleVerifier), plain, root], childEnv)
    )
    if (
      !/^voice-intel-verified\.[A-Za-z0-9_]+$/.test(relative(root, verified)) ||
      !(await lstat(verified)).isDirectory() ||
      /[\r\n]/.test(verified)
    )
      throw new Error('Unexpected private Intel Voice output directory')
    await rm(plain)
    await rm(ciphertext)
    await appendFile(env.GITHUB_ENV, 'ADEA_VERIFIED_INTEL_VOICE_DIR=' + verified + '\n')
  } catch (error) {
    await rm(root, { recursive: true, force: true })
    throw error
  }
}

if (import.meta.main) await main(process.argv.slice(2), process.env)
