// Private staging only. This neither publishes nor qualifies an installer as OS-trusted.
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { spawnSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  inspectStagedStep,
  releasePlatform,
  stageBuildStep,
} from '@adea-ai/app-framework/release-steps'
import {
  readDispatch,
  verifyGitlabAdmission,
  verifyGitlabTag,
} from '../../../scripts/release/hosted-desktop-evidence.mjs'
import { stageGithubPreviewLinux } from './stage-github-preview-linux'
import { githubPreviewStageConfig } from './github-release-config.mjs'
import {
  linuxActivationProvenanceBytes,
  nativeWrapperProvenanceBytes,
  verifyReleasePayload,
} from './verify-release-payload.mjs'

const [directory, tool, runtime, output, ...extra] = process.argv.slice(2)
if (!directory || extra.length) throw new Error('Invalid private output arguments')
const identity = readDispatch(process.env)
await verifyGitlabTag(identity)
const proof = await verifyGitlabAdmission(identity)
const platform = releasePlatform(process.env.DESKTOP_PLATFORM)
const legacy = JSON.parse(await readFile('release-config.json', 'utf8'))
const config = githubPreviewStageConfig(legacy, proof)
const context = { env: process.env, config, tag: identity.tag, platform, local: true }
await stageBuildStep(context, directory, 'shell/artifacts')
const { archive } = await inspectStagedStep(context, directory)
verifyReleasePayload(platform, archive, {
  patchedNativeWrapper: await nativeWrapperProvenanceBytes(platform),
  patchedLinuxActivationHelper: await linuxActivationProvenanceBytes(platform, archive),
})
if (platform.startsWith('linux-')) {
  if (!tool || !runtime || !output)
    throw new Error('Linux staging requires both pinned native packaging tools')
  await stageGithubPreviewLinux({
    archive,
    output,
    tool,
    runtime,
    tag: identity.tag,
    sourceSha: identity.sourceSha,
  })
} else if (tool || runtime || output) {
  throw new Error('Non-Linux staging cannot request Linux packaging')
}
if (platform === 'windows-x64') {
  const temporary = await mkdtemp(join(tmpdir(), 'adea-private-stage-config-'))
  try {
    const path = join(temporary, 'stage.json')
    await writeFile(path, JSON.stringify(config), { flag: 'wx', mode: 0o600 })
    const result = spawnSync(
      process.execPath,
      [
        'node_modules/@adea-ai/app-framework-release-tools/dist/cli.js',
        'stage-windows-standalone',
        path,
        identity.tag,
        directory,
      ],
      { stdio: 'inherit' }
    )
    if (result.status !== 0) throw new Error('Windows standalone Setup EXE staging failed')
  } finally {
    await rm(temporary, { recursive: true, force: true })
  }
}
