// release:inspect: the framework's staged payload check (exactly the configured
// assets, an installer that embeds the staged archive) plus Adea's bundle
// contents gate.
import { readFile } from 'node:fs/promises'
import { inspectStagedStep, releasePlatform } from '@adea-ai/app-framework/release-steps'
import {
  linuxActivationProvenanceBytes,
  nativeWrapperProvenanceBytes,
  verifyReleasePayload,
} from './verify-release-payload.mjs'

// `--local`: a local release; the framework inspects the staged installer read-only on this
// (matching) machine instead of requiring a disposable GitHub-hosted runner.
const args = process.argv.slice(2)
const local = args.includes('--local')
const [argument, directory, ...extra] = args.filter((value) => value !== '--local')
const tag = process.env.RELEASE_TAG
if (!directory || extra.length || !tag)
  throw new Error('Expected [--local], platform, staging directory and RELEASE_TAG')
const platform = releasePlatform(argument)
const config = JSON.parse(await readFile('release-config.json', 'utf8'))
const { identity, archive } = await inspectStagedStep(
  { env: process.env, config, tag, platform, ...(local ? { local } : {}) },
  directory
)
const contents = verifyReleasePayload(platform, archive, {
  patchedLinuxActivationHelper: await linuxActivationProvenanceBytes(platform, archive),
  patchedNativeWrapper: await nativeWrapperProvenanceBytes(platform),
})
console.log(JSON.stringify({ identity, contents }))
