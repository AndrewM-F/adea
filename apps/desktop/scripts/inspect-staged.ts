// release:inspect: the framework's staged payload check (exactly the configured
// assets, an installer that embeds the staged archive) plus Adea's bundle
// contents gate.
import { readFile } from 'node:fs/promises'
import { inspectStagedStep, releasePlatform } from '@adea-ai/app-framework/release-steps'
import { verifyReleasePayload } from './verify-release-payload.mjs'

const [argument, directory, ...extra] = process.argv.slice(2)
const tag = process.env.RELEASE_TAG
if (!directory || extra.length || !tag)
  throw new Error('Expected platform, staging directory and RELEASE_TAG')
const platform = releasePlatform(argument)
const config = JSON.parse(await readFile('release-config.json', 'utf8'))
const { identity, archive } = await inspectStagedStep(
  { env: process.env, config, tag, platform },
  directory
)
const contents = verifyReleasePayload(platform, archive)
console.log(JSON.stringify({ identity, contents }))
