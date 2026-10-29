// release:inspect: check a staged (fresh or retained) platform payload before
// its installer is executed: exactly the configured assets, an installer that
// embeds the staged archive and Adea's bundle contents gate.
import { readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { verifyInstallerPayload } from '@adea-ai/app-framework/installer-identity'
import { parseReleaseConfig } from '@adea-ai/app-framework/release-config'
import { platformArguments, releaseConfig } from './release-identity'
import { verifyReleasePayload } from './verify-release-payload.mjs'

const { platform, directory, tag } = platformArguments()
const config = await releaseConfig()
const assets = parseReleaseConfig(config).requirements(tag).platforms[platform]
if (!assets || assets.length !== 2) throw new Error('Expected one installer and one archive')
const entries = await readdir(directory, { withFileTypes: true })
if (
  entries.length !== assets.length ||
  entries.some((entry) => !entry.isFile() || !assets.includes(entry.name))
)
  throw new Error('Staged platform directory contains unexpected files')
const identity = await verifyInstallerPayload({
  platform,
  appName: config.appName,
  installer: join(directory, assets[0]!),
  archive: join(directory, assets[1]!),
})
const contents = verifyReleasePayload(platform, join(directory, assets[1]!))
console.log(JSON.stringify({ identity, contents }))
