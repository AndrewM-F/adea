/*
 * Prompt links (adea#398): a shareable, versioned draft for ADEA. A link carries a prompt and,
 * optionally, one recognized GitLab or GitHub reference (a repository, merge request, pull request
 * or issue), an agent and model preference, and an existing session id. Opening one only ever
 * shows a draft for review: it sends nothing, clones nothing, switches no branch and changes no
 * permission, and a session id opens only a session the person can already see.
 *
 * The payload rides in the URL fragment on the web (`/#prompt/v1/<payload>`) so it never reaches a
 * server log or a Referer header, and in the path on the desktop (`adea://prompt/v1/<payload>`),
 * which the shell turns into the same fragment. The payload is base64url JSON with exact keys.
 * Everything here is pure, so the shell, the web app and the tests read a link the same way.
 */

/** The only payload version this build reads. */
export const PROMPT_LINK_VERSION = 'v1'
/** The fragment a web prompt link starts with. */
export const PROMPT_LINK_HASH_PREFIX = `#prompt/${PROMPT_LINK_VERSION}/`
/** The longest prompt a link carries, in characters. */
export const PROMPT_LINK_MAX_PROMPT = 4000
/** The longest encoded payload, in characters; well under a desktop open-url bound. */
export const PROMPT_LINK_MAX_PAYLOAD = 8192

export type PromptLinkProvider = 'gitlab' | 'github'
export type PromptLinkRefKind = 'repository' | 'merge_request' | 'pull_request' | 'issue'

/** A recognized forge reference, normalized: never the URL as typed. */
export type PromptLinkRef = Readonly<{
  provider: PromptLinkProvider
  host: string
  /** The full repository path, nested GitLab namespaces included (`group/sub/project`). */
  repository: string
  kind: PromptLinkRefKind
  /** The merge request, pull request or issue number. */
  number?: number
  /** The canonical https URL rebuilt from the parts above. */
  url: string
}>

export type PromptLink = Readonly<{
  prompt: string
  ref?: PromptLinkRef
  /** A harness preference (`claude-code`, `codex`); a hint only, never applied without the person. */
  harness?: string
  /** A model preference; a hint only. */
  model?: string
  /** An existing session; it opens only if the person can already see it. */
  session?: string
}>

export type PromptLinkFailure =
  | 'malformed'
  | 'too_large'
  | 'unsupported_version'
  | 'hidden_characters'
  | 'unrecognized_reference'
  | 'credential'

export type PromptLinkResult =
  | Readonly<{ ok: true; link: PromptLink }>
  | Readonly<{ ok: false; reason: PromptLinkFailure }>

/** The forges a reference may name. Self-managed hosts are not recognized yet. */
const HOSTS: Readonly<Record<string, PromptLinkProvider>> = {
  'gitlab.com': 'gitlab',
  'github.com': 'github',
}

const PREFERENCE = /^[a-z0-9][a-z0-9._:/-]{0,63}$/i
const SESSION = /^[A-Za-z0-9_:.-]{1,128}$/
const SEGMENT = /^[A-Za-z0-9_.-]{1,100}$/
const NUMBER = /^[1-9][0-9]{0,9}$/
const BASE64URL = /^[A-Za-z0-9_-]+$/

/**
 * Characters a reader cannot see or that reorder what they see, other than controls: everything
 * Unicode marks as ignorable (zero-width, blank filler, bidirectional, tag and variation
 * characters, the byte-order mark), and the annotation and hieroglyph format characters it
 * leaves out.
 */
const HIDDEN = /[\p{Default_Ignorable_Code_Point}\u{fff9}-\u{fffb}\u{13430}-\u{1343f}]/u

/**
 * The hidden characters an emoji is written with: one text or emoji selector after a character
 * that takes it, a keycap, and the flags of England, Scotland and Wales.
 */
const EMOJI_SEQUENCE =
  /[0-9#*]\u{fe0f}\u{20e3}|(?![0-9#*])\p{Emoji}[\u{fe0e}\u{fe0f}]|\u{1f3f4}\u{e0067}\u{e0062}(?:\u{e0065}\u{e006e}\u{e0067}|\u{e0073}\u{e0063}\u{e0074}|\u{e0077}\u{e006c}\u{e0073})\u{e007f}/gu

/** An emoji made of several, such as a family or a profession: each one joined to the next. */
const JOINED_EMOJI =
  /\p{Extended_Pictographic}(?:\u{fe0f}|\p{Emoji_Modifier})?(?:\u{200d}\p{Extended_Pictographic}(?:\u{fe0f}|\p{Emoji_Modifier})?)+/gu

/** A letter of a script whose spelling uses the zero-width joiner and non-joiner. */
const JOINING_LETTER = String.raw`(?=\p{L})[${[
  'Adlam',
  'Arabic',
  'Bengali',
  'Devanagari',
  'Gujarati',
  'Gurmukhi',
  'Kannada',
  'Khmer',
  'Malayalam',
  'Mongolian',
  'Myanmar',
  'Nko',
  'Oriya',
  'Sinhala',
  'Syriac',
  'Tamil',
  'Telugu',
]
  .map((script) => String.raw`\p{Script_Extensions=${script}}`)
  .join('')}]`
/**
 * Where those scripts write one: after such a letter and its marks, and, in Arabic script, between
 * a word or number of any script and its ending. One at a time, so a second one stays hidden.
 */
const SPELLED_JOINER = /* @__PURE__ */ new RegExp(
  String.raw`${JOINING_LETTER}\p{M}*[\u200c\u200d](?:\p{M}+[\u200c\u200d])*|[\p{L}\p{N}]\p{M}*\u200c(?=(?=\p{L})\p{Script_Extensions=Arabic})`,
  'gu'
)

/** C0/C1 controls other than tab and newline. */
function isControl(code: number): boolean {
  return (code <= 0x1f && code !== 0x09 && code !== 0x0a) || (code >= 0x7f && code <= 0x9f)
}

/**
 * Shapes that look like a credential. A link with one is never built, and an opened link that
 * carries one says so before the draft is used.
 */
const CREDENTIAL =
  /(glpat-[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{30,}|sk-[A-Za-z0-9_-]{20,}|AKIA[0-9A-Z]{16}|xox[abposr]-[A-Za-z0-9-]{10,}|-----BEGIN [A-Z ]*PRIVATE KEY-----)/

/** Whether a text holds something shaped like a token or private key. */
export function promptLooksLikeCredential(text: string): boolean {
  return CREDENTIAL.test(text)
}

/**
 * Whether a text holds a hidden or reordering character. A prompt carrying one is refused rather
 * than cleaned, so what the sender wrote is never silently changed into something else.
 */
export function promptHasHiddenCharacters(text: string): boolean {
  for (const char of text) if (isControl(char.codePointAt(0)!)) return true
  // A space stands in for each one, so what is left on either side never joins into another. The
  // marks beside a joiner stay, because some of them are hidden characters themselves.
  return HIDDEN.test(
    text
      .replace(JOINED_EMOJI, ' ')
      .replace(EMOJI_SEQUENCE, ' ')
      .replace(SPELLED_JOINER, (spelled) => spelled.replace(/[\u200c\u200d]/g, ' '))
  )
}

/** A prompt as a link carries it: NFC, `\n` line ends, no trailing whitespace on the whole. */
export function normalizePrompt(text: string): string {
  return text.normalize('NFC').replace(/\r\n?/g, '\n').trimEnd()
}

/**
 * A GitLab or GitHub URL as a reference, or undefined when it is anything else: another scheme or
 * host, credentials, a port, an unknown page, or a path segment outside the forge's own alphabet.
 * The query and fragment are dropped.
 */
export function parsePromptLinkRef(value: string): PromptLinkRef | undefined {
  if (typeof value !== 'string' || value.length > 2048) return undefined
  let url: URL
  try {
    url = new URL(value)
  } catch {
    return undefined
  }
  if (url.protocol !== 'https:' || url.username || url.password || url.port) return undefined
  const host = url.hostname.toLowerCase()
  const provider = HOSTS[host]
  if (!provider) return undefined
  const segments = url.pathname.replace(/\/+$/, '').split('/').slice(1)
  if (segments.some((segment) => segment.length === 0)) return undefined
  const build = (repository: string[], kind: PromptLinkRefKind, number?: string) => {
    if (repository.length < 2 || !repository.every((segment) => SEGMENT.test(segment)))
      return undefined
    if (repository.some((segment) => segment === '.' || segment === '..')) return undefined
    if (number !== undefined && !NUMBER.test(number)) return undefined
    const path = repository.join('/')
    const suffix =
      kind === 'repository'
        ? ''
        : provider === 'github'
          ? `/${kind === 'pull_request' ? 'pull' : 'issues'}/${number}`
          : `/-/${kind === 'merge_request' ? 'merge_requests' : 'issues'}/${number}`
    return {
      provider,
      host,
      repository: path,
      kind,
      ...(number !== undefined ? { number: Number(number) } : {}),
      url: `https://${host}/${path}${suffix}`,
    } satisfies PromptLinkRef
  }
  if (provider === 'github') {
    if (segments.length === 2) return build(segments, 'repository')
    if (segments.length === 4 && segments[2] === 'pull')
      return build(segments.slice(0, 2), 'pull_request', segments[3])
    if (segments.length === 4 && segments[2] === 'issues')
      return build(segments.slice(0, 2), 'issue', segments[3])
    return undefined
  }
  // GitLab: any namespace depth; a page under the project follows its `/-/` separator.
  const separator = segments.indexOf('-')
  if (separator === -1) return segments.length <= 20 ? build(segments, 'repository') : undefined
  const rest = segments.slice(separator + 1)
  const repository = segments.slice(0, separator)
  if (repository.length > 20 || rest.length !== 2) return undefined
  if (rest[0] === 'merge_requests') return build(repository, 'merge_request', rest[1])
  if (rest[0] === 'issues' || rest[0] === 'work_items') return build(repository, 'issue', rest[1])
  return undefined
}

/** A short label for a reference: `group/project!12`, `owner/repo#4`. */
export function promptLinkRefLabel(ref: PromptLinkRef): string {
  if (ref.number === undefined) return ref.repository
  const mark = ref.provider === 'gitlab' && ref.kind === 'merge_request' ? '!' : '#'
  return `${ref.repository}${mark}${ref.number}`
}

function toBase64Url(text: string): string {
  const bytes = new TextEncoder().encode(text)
  let binary = ''
  for (const byte of bytes) binary += String.fromCharCode(byte)
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

function fromBase64Url(value: string): string | undefined {
  if (!BASE64URL.test(value)) return undefined
  try {
    const binary = atob(value.replace(/-/g, '+').replace(/_/g, '/'))
    const bytes = Uint8Array.from(binary, (char) => char.charCodeAt(0))
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  } catch {
    return undefined
  }
}

type Wire = { p: string; r?: string; h?: string; m?: string; s?: string }

/** Checks a decoded link's parts; the same rules apply to building one and to opening one. */
function checkLink(link: PromptLink): PromptLinkFailure | undefined {
  if (typeof link.prompt !== 'string' || normalizePrompt(link.prompt).length === 0)
    return 'malformed'
  if (link.prompt.length > PROMPT_LINK_MAX_PROMPT) return 'too_large'
  if (promptHasHiddenCharacters(link.prompt)) return 'hidden_characters'
  if (link.harness !== undefined && !PREFERENCE.test(link.harness)) return 'malformed'
  if (link.model !== undefined && !PREFERENCE.test(link.model)) return 'malformed'
  if (link.session !== undefined && !SESSION.test(link.session)) return 'malformed'
  return undefined
}

/**
 * The payload of a link (the part after `v1/`), or why it cannot be built. A prompt that looks like
 * it holds a credential is refused: a link is meant to be pasted into an issue or a chat.
 */
export function encodePromptLink(link: PromptLink): PromptLinkResult & { payload?: string } {
  const prompt = normalizePrompt(link.prompt ?? '')
  const candidate: PromptLink = { ...link, prompt }
  const failure = checkLink(candidate)
  if (failure) return { ok: false, reason: failure }
  if (promptLooksLikeCredential(prompt)) return { ok: false, reason: 'credential' }
  const wire: Wire = { p: prompt }
  if (link.ref) wire.r = link.ref.url
  if (link.harness) wire.h = link.harness
  if (link.model) wire.m = link.model
  if (link.session) wire.s = link.session
  const payload = toBase64Url(JSON.stringify(wire))
  if (payload.length > PROMPT_LINK_MAX_PAYLOAD) return { ok: false, reason: 'too_large' }
  return { ok: true, link: candidate, payload }
}

/** Reads one payload strictly: exact keys, bounded sizes, a recognized reference. */
export function decodePromptLinkPayload(payload: string): PromptLinkResult {
  if (typeof payload !== 'string' || payload.length === 0) return { ok: false, reason: 'malformed' }
  if (payload.length > PROMPT_LINK_MAX_PAYLOAD) return { ok: false, reason: 'too_large' }
  const json = fromBase64Url(payload)
  if (json === undefined) return { ok: false, reason: 'malformed' }
  let wire: unknown
  try {
    wire = JSON.parse(json)
  } catch {
    return { ok: false, reason: 'malformed' }
  }
  if (typeof wire !== 'object' || wire === null || Array.isArray(wire))
    return { ok: false, reason: 'malformed' }
  const record = wire as Record<string, unknown>
  const allowed = new Set(['p', 'r', 'h', 'm', 's'])
  if (Object.keys(record).some((key) => !allowed.has(key)))
    return { ok: false, reason: 'malformed' }
  for (const key of Object.keys(record))
    if (typeof record[key] !== 'string') return { ok: false, reason: 'malformed' }
  const { p, r, h, m, s } = record as Wire
  let ref: PromptLinkRef | undefined
  if (r !== undefined) {
    ref = parsePromptLinkRef(r)
    if (!ref) return { ok: false, reason: 'unrecognized_reference' }
  }
  const link: PromptLink = {
    prompt: p,
    ...(ref ? { ref } : {}),
    ...(h !== undefined ? { harness: h } : {}),
    ...(m !== undefined ? { model: m } : {}),
    ...(s !== undefined ? { session: s } : {}),
  }
  const failure = checkLink(link)
  if (failure) return { ok: false, reason: failure }
  return { ok: true, link: { ...link, prompt: normalizePrompt(p) } }
}

/**
 * The payload a location hash carries, `null` when the hash is not a prompt link at all, and
 * `unsupported_version` for a prompt link of another version.
 */
export function promptLinkPayloadFromHash(
  hash: string
): string | null | Readonly<{ unsupported: true }> {
  if (!hash.startsWith('#prompt/')) return null
  if (!hash.startsWith(PROMPT_LINK_HASH_PREFIX)) return { unsupported: true }
  return hash.slice(PROMPT_LINK_HASH_PREFIX.length)
}

/** Reads a location hash: `null` when it is not a prompt link. */
export function decodePromptLinkHash(hash: string): PromptLinkResult | null {
  const payload = promptLinkPayloadFromHash(hash)
  if (payload === null) return null
  if (typeof payload !== 'string') return { ok: false, reason: 'unsupported_version' }
  return decodePromptLinkPayload(payload)
}

/** The web link for a payload on an origin (`https://adea.dev`). */
export function promptLinkWebUrl(origin: string, payload: string): string {
  return `${origin.replace(/\/+$/, '')}/${PROMPT_LINK_HASH_PREFIX}${payload}`
}

/**
 * The fragment a desktop `adea://prompt/v1/<payload>` (or `adea-dev://`) URL opens, or undefined
 * for anything else: another host, credentials, a query, a fragment, or a payload that does not
 * decode. The shell hands only this fragment to the window.
 */
export function promptLinkHashFromDesktopUrl(
  rawUrl: string,
  schemes: readonly string[]
): string | undefined {
  if (typeof rawUrl !== 'string' || rawUrl.length > PROMPT_LINK_MAX_PAYLOAD + 64) return undefined
  const match = /^([a-z][a-z0-9-]*):\/\/prompt\/v1\/([A-Za-z0-9_-]+)$/.exec(rawUrl)
  if (!match || !schemes.includes(match[1]!)) return undefined
  const payload = match[2]!
  return decodePromptLinkPayload(payload).ok ? `${PROMPT_LINK_HASH_PREFIX}${payload}` : undefined
}

/** One project that holds a repository, as the opening window reads its own authorized data. */
export type PromptLinkProjectCandidate = Readonly<{
  projectId: string
  name: string
  provider: 'github' | 'gitlab' | 'other'
  host: string
  /** The repository path the binding records (`group/sub/project`). */
  ownerPath: string
}>

/** One repository as `host/full/path`, without case, port or a trailing `.git`. */
const repositoryKey = (host: string, path: string) =>
  `${host.toLowerCase().replace(/:\d+$/, '')}/${path
    .replace(/\.git$/i, '')
    .replace(/^\/+|\/+$/g, '')
    .toLowerCase()}`

/**
 * The projects whose repository is the one a reference names: same host and full path, compared
 * without case and without a trailing `.git`. Never a fuzzy match: a fork or a sibling namespace
 * is a different project.
 */
export function matchPromptLinkProjects(
  ref: PromptLinkRef,
  candidates: readonly PromptLinkProjectCandidate[]
): PromptLinkProjectCandidate[] {
  const wanted = repositoryKey(ref.host, ref.repository)
  const seen = new Set<string>()
  return candidates.filter((candidate) => {
    if (
      repositoryKey(candidate.host, candidate.ownerPath) !== wanted ||
      seen.has(candidate.projectId)
    )
      return false
    seen.add(candidate.projectId)
    return true
  })
}
