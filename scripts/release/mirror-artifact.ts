// Reads what a hosted workflow kept on the GitHub mirror, for the GitLab jobs that publish it.
import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

export const MIRROR = 'andrewm-f/adea'

export async function getJson(url: string, headers: Record<string, string> = {}): Promise<unknown> {
  const response = await fetch(url, { headers: { Accept: 'application/json', ...headers } })
  if (!response.ok) throw new Error(`GET ${url.split('?')[0]} returned ${response.status}`)
  return response.json()
}

/**
 * Picks the newest unexpired artifact with exactly this name from a GitHub artifacts listing. A run
 * of a fork's pull request lists its artifacts here too, so only the mirror's own commits count.
 */
export function pickArtifact(
  listing: unknown,
  name: string
): { id: number; url: string } | undefined {
  const rows = (listing as { artifacts?: unknown } | null)?.artifacts
  if (!Array.isArray(rows)) return undefined
  const usable = rows
    .map(
      (row) =>
        row as {
          id?: unknown
          name?: unknown
          expired?: unknown
          archive_download_url?: unknown
          created_at?: unknown
          workflow_run?: { repository_id?: unknown; head_repository_id?: unknown } | null
        }
    )
    .filter(
      (row) =>
        row.name === name &&
        row.expired === false &&
        typeof row.workflow_run?.repository_id === 'number' &&
        row.workflow_run.head_repository_id === row.workflow_run.repository_id &&
        typeof row.id === 'number' &&
        typeof row.archive_download_url === 'string' &&
        // GitHub answers with the owner's own capitals.
        row.archive_download_url
          .toLowerCase()
          .startsWith(`https://api.github.com/repos/${MIRROR}/actions/artifacts/`)
    )
    .toSorted((a, b) => String(b.created_at).localeCompare(String(a.created_at)))
  const row = usable[0]
  return row ? { id: row.id as number, url: row.archive_download_url as string } : undefined
}

/** Unpacks the newest artifact with this name into the new folder dir; false when there is none. */
export async function downloadMirrorArtifact(
  name: string,
  token: string,
  dir: string
): Promise<boolean> {
  const auth = { Authorization: `Bearer ${token}`, 'X-GitHub-Api-Version': '2022-11-28' }
  const listing = await getJson(
    `https://api.github.com/repos/${MIRROR}/actions/artifacts?name=${name}&per_page=100`,
    auth
  )
  const artifact = pickArtifact(listing, name)
  if (!artifact) return false
  // The archive URL redirects to signed storage, which must not receive the GitHub token.
  const redirect = await fetch(artifact.url, { headers: auth, redirect: 'manual' })
  const location = redirect.headers.get('location')
  if (redirect.status !== 302 || !location?.startsWith('https://'))
    throw new Error('No artifact download location')
  const zip = await fetch(location)
  if (!zip.ok) throw new Error(`artifact download returned ${zip.status}`)
  const scratch = mkdtempSync(join(tmpdir(), 'mirror-artifact-'))
  try {
    const file = join(scratch, 'artifact.zip')
    writeFileSync(file, new Uint8Array(await zip.arrayBuffer()))
    if (spawnSync('python3', ['-m', 'zipfile', '-e', file, dir]).status !== 0)
      throw new Error(`could not unpack the ${name} artifact`)
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
  return true
}
