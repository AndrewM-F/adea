// The packages scripts/release/publish-packages.ts publishes, in order. Never add an engine package.
// .circleci/config.yml decides through scripts/release/publish-pending.ts whether any of them still
// needs a version, so every list consumer reads this one.
export const PUBLISH_PACKAGES: readonly string[] = [
  'packages/app-sdk',
  'packages/audio',
  'packages/spatial',
]

/** Where one version sits relative to another: below, equal, or above. */
export type VersionOrder = -1 | 0 | 1

// Release Please publishes stable x.y.z versions; fail closed on other formats.
function parseStableVersion(version: string): bigint[] {
  const match = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.exec(version)
  if (!match) {
    throw new Error(`expected a stable three-part version, received ${version}`)
  }
  return match.slice(1).map(BigInt)
}

export function compareStableVersions(left: string, right: string): VersionOrder {
  const leftParts = parseStableVersion(left)
  const rightParts = parseStableVersion(right)
  for (let index = 0; index < leftParts.length; index++) {
    if (leftParts[index] < rightParts[index]) return -1
    if (leftParts[index] > rightParts[index]) return 1
  }
  return 0
}

/** Return false for an already-published exact version; refuse non-forward releases. */
export function shouldPublishVersion(
  version: string,
  exactVersion: string | null | undefined,
  latestVersion: string | null | undefined
): boolean {
  if (exactVersion === version) return false
  if (exactVersion !== null && exactVersion !== undefined) {
    throw new Error(`registry returned unexpected exact version ${exactVersion} for ${version}`)
  }
  if (latestVersion) {
    const comparison = compareStableVersions(version, latestVersion)
    if (comparison <= 0) {
      const relation = comparison === 0 ? 'matches' : 'is below'
      throw new Error(
        `refusing to publish ${version} because it ${relation} latest ${latestVersion}`
      )
    }
  } else {
    parseStableVersion(version)
  }
  return true
}

/**
 * npm trusted publishing (OIDC) only works for a package that already exists on the registry, so
 * a package's first version is published by hand. Until then CI's attempt is refused with an auth
 * or not-found error; that refusal must not turn every release red.
 */
export function isFirstPublishRefusal(
  latestVersion: string | null | undefined,
  output: string
): boolean {
  if (latestVersion) return false
  return /\b(E404|E401|E403|ENEEDAUTH)\b/.test(output)
}
