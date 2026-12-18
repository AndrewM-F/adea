// Fetch only the reviewed production Voice asset for the admitted native Intel runner.
import { spawnSync } from 'node:child_process'
import { appendFile, lstat, mkdir, realpath, rm } from 'node:fs/promises'
import { isAbsolute, join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  assertReviewedIntelCapsuleVerifier,
  intelCapsuleVerifier,
} from '../../apps/desktop/scripts/hosted-intel-voice-root.ts'
import { readDispatch, verifyGitlabAdmission, verifyGitlabTag } from './hosted-desktop-evidence.ts'

const base = fileURLToPath(new URL('./vendor/hosted-desktop/', import.meta.url))
async function intelScratch(
  env: NodeJS.ProcessEnv,
  host: { platform: string; arch: string } = process
): Promise<string> {
  const runnerTemp = env.RUNNER_TEMP ?? ''
  if (
    env.CI !== 'true' ||
    env.GITHUB_ACTIONS !== 'true' ||
    env.RUNNER_ENVIRONMENT !== 'github-hosted' ||
    env.DESKTOP_PLATFORM !== 'macos-x64' ||
    host.platform !== 'darwin' ||
    host.arch !== 'x64' ||
    !isAbsolute(runnerTemp)
  )
    throw new Error(
      'Only the disposable native GitHub Intel lane may use the production helper input'
    )
  return join(await realpath(runnerTemp), 'adea-intel-voice')
}

function runQuiet(command: string, args: string[], env: NodeJS.ProcessEnv): string {
  const result = spawnSync(command, args, {
    env,
    timeout: 180_000,
    stdio: ['pipe', 'pipe', 'ignore'],
    encoding: 'utf8',
  })
  if (result.error || result.status !== 0) throw new Error('Intel Voice secure preparation failed')
  return result.stdout.trim()
}

async function main(args: readonly string[], env: NodeJS.ProcessEnv): Promise<void> {
  const root = await intelScratch(env)
  if (args.length === 1 && args[0] === '--cleanup')
    return rm(root, { recursive: true, force: true })
  const githubEnv = env.GITHUB_ENV ?? ''
  if (args.length || !isAbsolute(githubEnv)) throw new Error('Missing Intel Voice job binding')
  const identity = readDispatch(env)
  await verifyGitlabTag(identity)
  await verifyGitlabAdmission(identity)
  assertReviewedIntelCapsuleVerifier()
  process.umask(0o077)
  await mkdir(root, { mode: 0o700 })
  try {
    const plain = join(root, 'voice-intel.tar')
    runQuiet('python3', ['-B', join(base, 'production_intel_voice.py'), plain], env)
    const verified = await realpath(
      runQuiet('python3', ['-B', fileURLToPath(intelCapsuleVerifier), plain, root], env)
    )
    if (
      !/^voice-intel-verified\.[A-Za-z0-9_]+$/.test(relative(root, verified)) ||
      !(await lstat(verified)).isDirectory() ||
      /[\r\n]/.test(verified)
    )
      throw new Error('Unexpected verified Intel Voice output directory')
    await rm(plain)
    await appendFile(githubEnv, 'ADEA_VERIFIED_INTEL_VOICE_DIR=' + verified + '\n')
  } catch (error) {
    await rm(root, { recursive: true, force: true })
    throw error
  }
}

if (import.meta.main) await main(process.argv.slice(2), process.env)
