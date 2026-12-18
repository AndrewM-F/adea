// Only the exact lock accepted by Suite !1100 can act as the SDK's Intel-only lock root.
import { createHash } from 'node:crypto'
import { lstatSync, readFileSync, realpathSync } from 'node:fs'
import { isAbsolute, join, relative } from 'node:path'

const approvedLock = '4646849b4dad0f4bde533f529996cef4bc88395c2ed73ac34176e700a7bda85b'

// Exact Test Suite !1100 verifier. It binds the reviewed cache-only lock and each .tar.gz.
export const intelCapsuleVerifier = new URL(
  '../../../scripts/release/vendor/hosted-desktop/verify_intel_voice_capsule.py',
  import.meta.url
)
export function assertReviewedIntelCapsuleVerifier(): void {
  const digest = createHash('sha256').update(readFileSync(intelCapsuleVerifier)).digest('hex')
  if (digest !== '3c78ff8e20d96bea983ab39c1fa1469a3c07e7e5a725b277f6c2422c03e19496')
    throw new Error('Intel Voice verifier differs from reviewed Test Suite !1100')
}

// Public integrity metadata only: exact retained Voice !244 payloads, not the private code inputs.
export const intelVoicePins = {
  'adea-voice-helper': {
    file: 'adea-voice-helper-0.4.0-macos-x64.tar.gz',
    sha256: 'fac7a727f90a41e14bc9eed34693396a7a017db7af1be28c1bae540660ae5bbd',
    executableSha256: 'ed6400b3f5df19b289319359d68e6951cfb682fa4635370a622e4c5adeec570c',
    codeSha256: 'eed1f69db10d638b9a30dcd1f4ab24b9da27de1538be08a93cda729898ad0a44',
    bytes: 562123,
  },
  'adea-transcribe-helper': {
    file: 'adea-transcribe-helper-0.4.0-macos-x64.tar.gz',
    sha256: '2dafe6b21d1b9e33aab1c727dded8c84b98f97722ff023a0fd3e7a68b39b090b',
    executableSha256: 'b6c270f420024420181c794d24e3d6314b6d8bd614e3e8f8bb545bc27a7b3028',
    codeSha256: 'fea47893bdd76aa182c4892c4140cc4726e5ef66ad65d265bdcb2f7058dc5eab',
    bytes: 4467908,
  },
}

/** The host facts the Intel-only check reads: its operating system and architecture. */
export interface IntelVoiceHost {
  platform: string
  arch: string
}

export function hostedIntelVoiceRoot(
  env: NodeJS.ProcessEnv = process.env,
  host: IntelVoiceHost = process
): string | undefined {
  const root = env.ADEA_VERIFIED_INTEL_VOICE_DIR
  if (!root) return undefined
  const runnerTemp = env.RUNNER_TEMP ?? ''
  if (
    env.CI !== 'true' ||
    env.GITHUB_ACTIONS !== 'true' ||
    env.RUNNER_ENVIRONMENT !== 'github-hosted' ||
    env.DESKTOP_PLATFORM !== 'macos-x64' ||
    host.platform !== 'darwin' ||
    host.arch !== 'x64' ||
    !isAbsolute(root) ||
    !isAbsolute(runnerTemp)
  )
    throw new Error('Unexpected Intel-only Voice cache context')

  const task = join(realpathSync(runnerTemp), 'adea-intel-voice')
  const canonical = realpathSync(root)
  if (
    canonical !== root ||
    !/^voice-intel-verified\.[A-Za-z0-9_]+$/.test(relative(task, canonical))
  )
    throw new Error('Unexpected Intel Voice cache directory')
  const lock = join(canonical, 'voice-helpers.lock.json')
  const info = lstatSync(lock)
  if (
    !info.isFile() ||
    info.size < 1 ||
    info.size > 16_384 ||
    createHash('sha256').update(readFileSync(lock)).digest('hex') !== approvedLock
  )
    throw new Error('Intel Voice lock is not the independently approved lock')
  return canonical
}
