// What the morning brief reads and says (adea#446). The shell reads the person's own GitHub and
// GitLab accounts itself, through the same Dev reads Home uses, and writes the brief from the
// typed answers: no agent, harness, shell or browser takes part.
//
// The brief lands in Octy's conversation, so another person's words stay out of it: a review
// request is named by its number, project and author, and only the viewer's own titles are quoted.
import type {
  DevOperation,
  DevResourceBinding,
  GitHubAccount,
  GitHubPullRequestSummary,
} from '../../../../../packages/types/src/dev-runtime'

import { isRecord } from './local-credentials'

/** The apps the brief can read. Each is a reader the shell calls, never a tool given to an agent. */
const PROVIDERS = ['github', 'gitlab'] as const
type Provider = (typeof PROVIDERS)[number]

/** One Dev read's value; rejects with the refusal's code in `refusal.code` when it is refused. */
export type BriefRead = (
  operation: DevOperation,
  body: Record<string, unknown>,
  resource?: DevResourceBinding
) => Promise<Record<string, unknown>>

export type BriefSources = Readonly<{
  /** The signed-in login per app that has a project here. */
  accounts: ReadonlyMap<Provider, string>
  /** Apps that did not say whether anyone is signed in (offline, rate limited). */
  unread: readonly Provider[]
  repos: readonly Readonly<{ id: string; name: string; provider: Provider }>[]
}>

/** The refusals that mean nobody is signed in to the app here, rather than a read that failed. */
const NOT_CONNECTED = new Set(['unauthenticated', 'capability_unavailable'])
const PAGE_LIMIT = 50
const MAX_PAGES = 4
const READS_AT_ONCE = 6
const MAX_TITLE = 100
/** Under the 4,000 characters one output field may hold. */
const MAX_BRIEF = 3800

const refusalCode = (error: unknown): string | undefined => {
  const refusal = isRecord(error) ? error.refusal : undefined
  return isRecord(refusal) && typeof refusal.code === 'string' ? refusal.code : undefined
}

async function pages(
  read: BriefRead,
  operation: DevOperation,
  body: Record<string, unknown>,
  resource?: DevResourceBinding
): Promise<Record<string, unknown>[]> {
  const items: Record<string, unknown>[] = []
  let cursor: string | undefined
  for (let page = 0; page < MAX_PAGES; page += 1) {
    const answer = await read(operation, { ...body, ...(cursor ? { cursor } : {}) }, resource)
    if (Array.isArray(answer.items)) items.push(...answer.items.filter(isRecord))
    if (typeof answer.nextCursor !== 'string' || !answer.nextCursor) break
    cursor = answer.nextCursor
  }
  return items
}

/** The apps with a project on this computer, and who is signed in to each. */
export async function readBriefSources(read: BriefRead): Promise<BriefSources> {
  const seen = new Set<string>()
  const repos = (await pages(read, 'dev.repo.list', { limit: 500 })).flatMap((repo) => {
    const remote = isRecord(repo.remote) ? repo.remote : undefined
    const provider = PROVIDERS.find((known) => known === remote?.provider)
    if (!provider || typeof repo.id !== 'string') return []
    const path = typeof remote?.ownerPath === 'string' ? remote.ownerPath : ''
    // Two checkouts of one repository are read once.
    const key = path ? `${provider}:${String(remote?.host)}:${path}`.toLowerCase() : repo.id
    if (seen.has(key)) return []
    seen.add(key)
    return [{ id: repo.id, name: path.split('/').at(-1) || provider, provider }]
  })
  const accounts = new Map<Provider, string>()
  const unread: Provider[] = []
  await Promise.all(
    PROVIDERS.filter((provider) => repos.some((repo) => repo.provider === provider)).map(
      async (provider) => {
        try {
          const account = (await read(
            `dev.${provider}.account`,
            {}
          )) as unknown as Partial<GitHubAccount>
          if (account.login) accounts.set(provider, account.login)
        } catch (error) {
          if (!NOT_CONNECTED.has(refusalCode(error) ?? '')) unread.push(provider)
        }
      }
    )
  )
  return { accounts, unread, repos }
}

/** Provider text as plain text on one line: no Markdown, link or mention survives in it. */
const plain = (value: string, limit = MAX_TITLE) => {
  // oxlint-disable-next-line no-control-regex -- control characters are what this removes
  const line = value.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim()
  const cut = [...line].length > limit ? `${[...line].slice(0, limit - 1).join('')}…` : line
  return cut.replace(/[\\`*_[\]<>()#~|!&@:]/g, '\\$&')
}

function link(label: string, url: string): string {
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    return label
  }
  if (parsed.protocol !== 'https:') return label
  return `[${label}](${parsed.href.replace(/\(/g, '%28').replace(/\)/g, '%29')})`
}

/**
 * What an open pull request of the viewer's own waits for them to do, or undefined. A repository
 * that requires no review gives no decision: there the reviews say it, as in Source control.
 */
function needs(pr: GitHubPullRequestSummary): string | undefined {
  if (pr.draft) return undefined
  if (pr.checks.state === 'failure' || pr.checks.failing > 0) return 'checks failed'
  const reviewed = (state: 'approved' | 'changes_requested') =>
    pr.reviews.some((review) => review.state === state)
  if (pr.reviewDecision === 'changes_requested' || reviewed('changes_requested'))
    return 'changes requested'
  if (pr.mergeable === 'conflicting') return 'has conflicts'
  const approved =
    pr.reviewDecision === 'approved' || (pr.reviewDecision === undefined && reviewed('approved'))
  if (approved && pr.checks.state !== 'pending' && !pr.autoMerge) return 'approved, ready to merge'
  return undefined
}

type Entry = Readonly<{ at: string; line: string }>

const newestFirst = (entries: readonly Entry[]) =>
  entries.toSorted((left, right) => right.at.localeCompare(left.at)).map((entry) => entry.line)

function section(title: string, lines: readonly string[], most: number): string[] {
  if (lines.length === 0) return []
  const more = lines.length - most
  return [
    `**${title} (${lines.length})**\n\n${[
      ...lines.slice(0, most).map((line) => `- ${line}`),
      ...(more > 0 ? [`- and ${more} more`] : []),
    ].join('\n')}`,
  ]
}

/** The brief's text, or undefined when not one of the connected apps' projects could be read. */
export async function writeBrief(
  read: BriefRead,
  sources: BriefSources
): Promise<string | undefined> {
  const repos = sources.repos.filter((repo) => sources.accounts.has(repo.provider))
  const reviews: Entry[] = []
  const own: Entry[] = []
  let missed = 0
  const readOne = async (repo: (typeof repos)[number]) => {
    let open: GitHubPullRequestSummary[]
    try {
      open = (await pages(
        read,
        `dev.${repo.provider}.pullRequestSummaries`,
        { repoId: repo.id, state: 'open', limit: PAGE_LIMIT },
        { kind: 'repository', id: repo.id, generation: 0 }
      )) as unknown as GitHubPullRequestSummary[]
    } catch {
      missed += 1
      return
    }
    const viewer = sources.accounts.get(repo.provider)!.toLowerCase()
    for (const pr of open) {
      if (pr.state !== 'open') continue
      const reference = `${plain(repo.name)} ${repo.provider === 'gitlab' ? '\\!' : '\\#'}${pr.number}`
      if (
        pr.requestedReviewers.some(
          (reviewer) => reviewer.kind !== 'team' && reviewer.login.toLowerCase() === viewer
        )
      ) {
        const from = pr.author ? ` from ${plain(pr.author.login)}` : ''
        reviews.push({ at: pr.updatedAt, line: `${link(reference, pr.url)}${from}` })
      } else if (pr.author?.login.toLowerCase() === viewer) {
        const need = needs(pr)
        if (need)
          own.push({
            at: pr.updatedAt,
            line: `${link(reference, pr.url)} ${plain(pr.title)}: ${need}`,
          })
      }
    }
  }
  for (let start = 0; start < repos.length; start += READS_AT_ONCE)
    await Promise.all(repos.slice(start, start + READS_AT_ONCE).map(readOne))
  if (missed === repos.length) return undefined

  const names = { github: 'GitHub', gitlab: 'GitLab' }
  const apps = PROVIDERS.filter((provider) => sources.accounts.has(provider))
    .map((provider) => names[provider])
    .join(' and ')
  const notes = [
    ...(reviews.length + own.length === 0
      ? [`Nothing on ${apps} ${missed > 0 ? 'that could be read ' : ''}needs you this morning.`]
      : []),
    ...(missed > 0
      ? [`${missed} ${missed === 1 ? 'project' : 'projects'} could not be read.`]
      : []),
    ...sources.unread.map((provider) => `${names[provider]} did not answer.`),
  ]
  let text = ''
  for (const most of [10, 6, 3, 1]) {
    text = [
      ...section('Waiting for your review', newestFirst(reviews), most),
      ...section('Yours that need you', newestFirst(own), most),
      ...(notes.length > 0 ? [notes.join(' ')] : []),
    ].join('\n\n')
    if (text.length <= MAX_BRIEF) break
  }
  return text
}
