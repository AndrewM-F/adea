// release:select-retained: reuse this tag's already built payload from an
// earlier attempt of the trusted release-assets workflow when one exists.
import { appendFile } from 'node:fs/promises'
import type { InstallerPlatform } from '@adea-ai/app-framework/installer-layout'
import { selectRetainedReleaseBuild } from '@adea-ai/app-framework/retained-release-build'
import { PLATFORMS, releaseConfig } from './release-identity'

const [platform, ...extra] = process.argv.slice(2)
const tag = process.env.RELEASE_TAG,
  output = process.env.GITHUB_OUTPUT
if (!platform || extra.length || !tag || !output || !PLATFORMS.includes(platform as never))
  throw new Error('Expected platform, RELEASE_TAG and GITHUB_OUTPUT')
const result = await selectRetainedReleaseBuild({
  env: process.env,
  config: await releaseConfig(),
  tag,
  platform: platform as InstallerPlatform,
})
await appendFile(
  output,
  result.reuse
    ? `reuse=true\nartifactId=${result.artifactId}\nrunId=${result.runId}\n`
    : 'reuse=false\n'
)
