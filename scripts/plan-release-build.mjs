import { execFileSync } from 'node:child_process'
import { appendFileSync } from 'node:fs'
import { calendarVersion, requiredPlatforms } from './release-policy.mjs'
import { githubApi } from './release-control.mjs'
if (process.env.GITHUB_ACTIONS !== 'true') throw new Error('CI build planning only')
const requested = process.env.RELEASE_TAG
const sourceSha = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim()
const tag =
  requested || `v${calendarVersion(new Date().toISOString())}-dev.${process.env.GITHUB_RUN_ID}`
const platforms = requiredPlatforms(tag)
if (requested) {
  const release = githubApi(`repos/${process.env.GITHUB_REPOSITORY}/releases/tags/${tag}`)
  const kind = tag.includes('-dev.') ? 'dev' : 'daily'
  if (
    release?.draft !== false ||
    !release.body?.includes(`adea-channel:${kind}`) ||
    !release.body.includes(`Source: ${sourceSha}`)
  )
    throw new Error('Unqualified release provenance')
  const ancestry = githubApi(`repos/${process.env.GITHUB_REPOSITORY}/compare/${sourceSha}...main`)
  if (!['ahead', 'identical'].includes(ancestry?.status))
    throw new Error('Release source must be merged on main')
  const workflow = githubApi(
    `repos/${process.env.GITHUB_REPOSITORY}/compare/${process.env.GITHUB_SHA}...main`
  )
  if (!['ahead', 'identical'].includes(workflow?.status))
    throw new Error('Publishing workflow must be merged on main')
}
for (const [key, value] of Object.entries({
  tag,
  source_sha: sourceSha,
  release_version: tag.slice(1),
  is_dev: String(tag.includes('-dev.')),
  publish: String(Boolean(requested)),
  native: String(!requested || platforms.length > 1),
}))
  appendFileSync(process.env.GITHUB_OUTPUT, `${key}=${value}\n`)
