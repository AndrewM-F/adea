// Direct source preview (`dev.skills.preview`): fetch a Git or local source with the pinned
// upstream, copy its skills into a private staging folder, and report what installing them would
// bring: names, digests, file counts, scripts and licenses. Nothing is installed for a harness.
//
// ADEA fetches a Git source itself: one commit (the ref, or the default branch), no submodules, no
// tags, no LFS objects, and never over the `file` or `ext` transports. The pinned upstream then
// reads that checkout as a local folder, so its own clone, which initialises submodules with
// `file` and `ssh` allowed, never runs for a preview. Private repositories use the machine's own
// Git credential helpers; ADEA adds none, and errors are redacted. Previews expire after 10
// minutes and their folders are removed.
import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdtemp, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, isAbsolute, join, sep } from 'node:path'

import type {
  SkillLicense,
  SkillPreview,
  SkillPreviewSkill,
} from '../../../../../../packages/types/src/dev-runtime'

import { gitExecutable } from '../worktrees/git-run'
import type { SkillFile } from './digest'
import { skillDigest } from './digest'
import { SkillError } from './errors'
import { readSkillTree } from './inventory'
import { parseSkillFrontmatter } from './scan'
import { safeSkillUrl } from './search'
import type { SkillsUpstream } from './upstream'

const SKILL_PREVIEW_TTL_MS = 10 * 60_000
const PREVIEWS_MAX = 8
const GIT_TIMEOUT_MS = 20_000
const CLONE_TIMEOUT_MS = 300_000
const SHA = /^[0-9a-f]{40}$/

type SourceKind = 'git-url' | 'shorthand' | 'local'

/**
 * Which sources a preview accepts: an https URL on an allowlisted Git host, a GitHub
 * `owner/repo[/path]` shorthand, or an absolute local path. Everything else (other schemes, ssh,
 * file URLs, credentials in the URL, `..` segments) is refused before anything is fetched.
 */
export function classifyPreviewSource(source: string): SourceKind {
  const text = source.trim()
  if (text !== source || /[\p{Cc}\s]/u.test(text))
    throw new SkillError('unsafe-path', 'source has spaces or control characters')
  if (isAbsolute(text)) {
    if (text.split(/[\\/]/).includes('..'))
      throw new SkillError('unsafe-path', 'source path has ..')
    return 'local'
  }
  if (/^[a-z][a-z0-9+.-]*:/i.test(text)) {
    const url = safeSkillUrl(text)
    if (!url || url.hostname === 'skills.sh' || url.search || url.hash)
      throw new SkillError('unsafe-path', 'only https GitHub and GitLab URLs can be previewed')
    if (url.pathname.split('/').includes('..'))
      throw new SkillError('unsafe-path', 'source path has ..')
    return 'git-url'
  }
  if (
    /^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/[A-Za-z0-9._-]{1,100}(?:\/[A-Za-z0-9._-]{1,100}){0,8}$/.test(
      text
    )
  ) {
    if (text.split('/').some((part) => part === '..' || part === '.'))
      throw new SkillError('unsafe-path', 'source path has ..')
    return 'shorthand'
  }
  throw new SkillError('unsafe-path', 'source is not a Git URL, owner/repo, or an absolute path')
}

export type RunGit = (
  args: readonly string[],
  signal?: AbortSignal,
  options?: Readonly<{ timeoutMs?: number; maxBuffer?: number }>
) => Promise<string>

/** The environment git runs with: no prompts, and nothing that widens transports or moves the
 *  repository (`GIT_ALLOW_PROTOCOL` would override `protocol.*.allow`). */
export function gitEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = { ...env, GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never' }
  for (const name of ['GIT_ALLOW_PROTOCOL', 'GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE'])
    delete out[name]
  out.GIT_LFS_SKIP_SMUDGE = '1'
  return out
}

const runGit: RunGit = (args, signal, options) =>
  new Promise((resolve, reject) => {
    execFile(
      gitExecutable(),
      [...args],
      {
        timeout: options?.timeoutMs ?? GIT_TIMEOUT_MS,
        maxBuffer: options?.maxBuffer ?? 256 * 1024,
        ...(signal ? { signal } : {}),
        env: gitEnv(),
      },
      (error, stdout) => (error ? reject(error) : resolve(String(stdout)))
    )
  })

// What git and Node print when the network is the problem, not the source.
const NETWORK_FAILURE =
  /could not resolve (?:host|proxy)|failed to connect|connect tunnel failed|ssl_connect|ssl_error_syscall|connection (?:refused|reset|timed out)|network is unreachable|no route to host|operation timed out|temporary failure in name resolution|\b(?:ENOTFOUND|ECONNREFUSED|ECONNRESET|ENETUNREACH|EHOSTUNREACH|ETIMEDOUT|EAI_AGAIN)\b/i

/**
 * A failed git fetch as a skills error: `offline` only when the network failed or git timed
 * out. A missing, private or misspelt repository is `upstream`, so the person is not told to wait
 * for a connection that is already there.
 */
export function gitFailure(error: unknown): SkillError {
  const failure = (typeof error === 'object' && error !== null ? error : {}) as {
    code?: unknown
    killed?: unknown
  }
  const message = error instanceof Error ? error.message : String(error)
  if (failure.code === 'ENOENT') return new SkillError('upstream', 'git is not installed')
  if (failure.killed === true || NETWORK_FAILURE.test(message))
    return new SkillError('offline', message)
  return new SkillError('upstream', message)
}

/** Where a Git source lives, read the way the pinned upstream reads it. */
export type GitSource = Readonly<{
  type: 'github' | 'gitlab'
  url: string
  ref?: string
  subpath?: string
}>

// Upstream's own aliases for renamed shorthand sources.
const SOURCE_ALIASES: Readonly<Record<string, string>> = {
  'coinbase/agentWallet': 'coinbase/agentic-wallet-skills',
  'vercel-labs/vercel-skills': 'vercel-labs/agent-skills',
}

function pathPart(part: string): string {
  let text: string
  try {
    text = decodeURIComponent(part)
  } catch {
    throw new SkillError('unsafe-path', 'source path is not valid')
  }
  if (text === '' || text === '.' || text === '..' || /[\\/\p{Cc}]/u.test(text))
    throw new SkillError('unsafe-path', 'source path has ..')
  return text
}

const subpathOf = (parts: readonly string[]) =>
  parts.length > 0 ? { subpath: parts.map(pathPart).join('/') } : {}

/**
 * The repository, ref and folder a `git-url` or `shorthand` source names: `owner/repo[/path]`,
 * `https://github.com/owner/repo[/tree/<ref>[/path]]` and
 * `https://gitlab.com/<group>/<project>[/-/tree/<ref>[/path]]`.
 */
export function parseGitSource(source: string, kind: 'git-url' | 'shorthand'): GitSource {
  if (kind === 'shorthand') {
    const [owner, repo, ...rest] = (SOURCE_ALIASES[source] ?? source).split('/')
    return { type: 'github', url: `https://github.com/${owner}/${repo}.git`, ...subpathOf(rest) }
  }
  const url = new URL(source)
  const parts = url.pathname.split('/').filter(Boolean)
  if (url.hostname === 'github.com') {
    const [owner, rawRepo, marker, ref, ...rest] = parts
    if (!owner || !rawRepo) throw new SkillError('unsafe-path', 'source is not a repository URL')
    const repoUrl = `https://github.com/${owner}/${rawRepo.replace(/\.git$/, '')}.git`
    if (marker === 'tree' && ref)
      return { type: 'github', url: repoUrl, ref: pathPart(ref), ...subpathOf(rest) }
    return { type: 'github', url: repoUrl }
  }
  const tree = parts.indexOf('-')
  const repoPath = (tree >= 0 ? parts.slice(0, tree) : parts).join('/').replace(/\.git$/, '')
  if (!repoPath.includes('/')) throw new SkillError('unsafe-path', 'source is not a repository URL')
  const repoUrl = `${url.origin}/${repoPath}.git`
  if (tree < 0) return { type: 'gitlab', url: repoUrl }
  const ref = parts[tree + 2]
  if (parts[tree + 1] !== 'tree' || !ref)
    throw new SkillError('unsafe-path', 'source is not a repository URL')
  return { type: 'gitlab', url: repoUrl, ref: pathPart(ref), ...subpathOf(parts.slice(tree + 3)) }
}

// Branch, tag or commit names only: nothing git could read as an option, a range or a refspec.
const SAFE_REF = /^(?![-./])(?!.*(?:\.\.|@\{|\/\/|\.lock(?:\/|$)))[A-Za-z0-9._/+-]{1,255}(?<![./])$/

// On every git call ADEA makes: no `file` or `ext` transport (a hostile `.gitmodules`, alias or
// redirect cannot reach a local repository or run a command), never recurse into submodules, and
// no Git LFS downloads.
const GIT_CONFIG: readonly string[] = [
  'protocol.file.allow=never',
  'protocol.ext.allow=never',
  'submodule.recurse=false',
  'filter.lfs.required=false',
  'filter.lfs.smudge=',
  'filter.lfs.clean=',
  'filter.lfs.process=',
  'core.longpaths=true',
].flatMap((entry) => ['-c', entry])

/** The message a preview shows when a skill's files are in a submodule ADEA did not fetch. */
export const SUBMODULES_NOT_FETCHED = 'This skill uses git submodules, which ADEA does not fetch.'

/**
 * Fetches one commit of a Git source into `dir`, without submodules, tags or LFS objects, and
 * checks it out. Returns the commit and the submodule folders (gitlinks) the checkout left empty.
 */
export async function fetchGitSource(
  source: GitSource,
  input: Readonly<{ dir: string; ref?: string; git?: RunGit; signal?: AbortSignal }>
): Promise<{ commit: string; gitlinks: readonly string[] }> {
  const git: RunGit = (args, signal, options) =>
    (input.git ?? runGit)([...GIT_CONFIG, ...args], signal, options)
  const wanted = input.ref ?? source.ref
  if (wanted !== undefined && !SAFE_REF.test(wanted))
    throw new SkillError('unsafe-path', 'ref is not a branch, tag or commit name')
  const pin = wanted && /^[0-9a-f]{40}$/i.test(wanted) ? wanted.toLowerCase() : wanted
  const { dir, signal } = input
  await git(['init', '--quiet', '--', dir], signal)
  await git(
    [
      '-C',
      dir,
      'fetch',
      '--quiet',
      '--depth=1',
      '--no-tags',
      '--no-recurse-submodules',
      '--',
      source.url,
      pin ?? 'HEAD',
    ],
    signal,
    { timeoutMs: CLONE_TIMEOUT_MS }
  )
  const commit = (
    await git(
      ['-C', dir, 'rev-parse', '--verify', '--end-of-options', 'FETCH_HEAD^{commit}'],
      signal
    )
  ).trim()
  if (!SHA.test(commit) || (pin && SHA.test(pin) && commit !== pin))
    throw new SkillError('upstream', 'the source could not be pinned to a commit')
  await git(['-C', dir, 'checkout', '--quiet', '--detach', commit], signal)
  const index = await git(['-C', dir, 'ls-files', '--stage', '-z'], signal, {
    maxBuffer: 16 * 1024 * 1024,
  })
  const gitlinks = index
    .split('\0')
    .filter((entry) => entry.startsWith('160000 '))
    .map((entry) => entry.slice(entry.indexOf('\t') + 1))
  return { commit, gitlinks }
}

/** The checkout folder a subpath names, or `undefined` when it is not in the checkout. A subpath
 *  that leads out of the checkout through a link is refused. */
async function checkoutFolder(checkout: string, subpath: string | undefined) {
  const root = await realpath(checkout)
  if (!subpath) return root
  const folder = await realpath(join(root, subpath)).catch(() => undefined)
  if (folder !== undefined && folder !== root && !folder.startsWith(`${root}${sep}`))
    throw new SkillError('unsafe-path', 'source path leads out of the repository')
  return folder
}

const SCRIPT = /\.(?:sh|bash|zsh|fish|ps1|psm1|bat|cmd|py|js|mjs|cjs|ts|rb|pl|php|lua|exe|bin)$/i
const LICENSE_FILE = /^(?:licen[cs]e|copying|unlicense)(?:[.-][a-z0-9.-]+)?$/i
const RESTRICTIVE =
  /\b(?:AGPL|SSPL|BUSL|Business Source|CC-BY-NC|NonCommercial|proprietary|all rights reserved)\b/i
const SPDX = /^[A-Za-z0-9.+-]{2,64}$/
const KNOWN_TEXTS: readonly [RegExp, string][] = [
  [/MIT License|Permission is hereby granted, free of charge/i, 'MIT'],
  [/Apache License,?\s+Version 2\.0/i, 'Apache-2.0'],
  [/Mozilla Public License,?\s+(?:Version|v\.?)\s*2\.0/i, 'MPL-2.0'],
  [/GNU AFFERO GENERAL PUBLIC LICENSE/i, 'AGPL-3.0'],
  [/GNU LESSER GENERAL PUBLIC LICENSE/i, 'LGPL'],
  [/GNU GENERAL PUBLIC LICENSE/i, 'GPL'],
  [/Redistribution and use in source and binary forms/i, 'BSD'],
  [/ISC License|Permission to use, copy, modify, and\/or distribute/i, 'ISC'],
  [/This is free and unencumbered software released into the public domain/i, 'Unlicense'],
  [/Creative Commons Attribution/i, 'CC-BY'],
]

/** License from the SKILL.md `license` field or a license file, flagged when restrictive. */
export function detectLicense(
  files: readonly SkillFile[],
  frontmatterLicense?: string
): SkillLicense {
  const file = files.find((entry) => !entry.path.includes('/') && LICENSE_FILE.test(entry.path))
  const declared = frontmatterLicense?.trim()
  let spdx = declared && SPDX.test(declared) ? declared : undefined
  let text = declared ?? ''
  if (file) {
    const body = Buffer.from(file.bytes).toString(
      'utf8',
      0,
      Math.min(file.bytes.byteLength, 16_384)
    )
    text += `\n${body}`
    spdx ??= KNOWN_TEXTS.find(([pattern]) => pattern.test(body))?.[1]
  }
  const restrictive =
    RESTRICTIVE.test(text) || /^(?:A?GPL|LGPL)/i.test(spdx ?? '') || /-NC\b/i.test(spdx ?? '')
  return {
    ...(spdx ? { spdx } : {}),
    ...(file ? { file: file.path } : {}),
    status: restrictive ? 'restrictive' : spdx ? 'known' : 'unknown',
  }
}

export const hasScripts = (files: readonly SkillFile[]) =>
  files.some(
    (file) => file.executable || SCRIPT.test(file.path) || file.path.split('/')[0] === 'scripts'
  )

function licenseField(skillMd: SkillFile | undefined): string | undefined {
  if (!skillMd) return undefined
  const text = Buffer.from(skillMd.bytes).toString('utf8', 0, 8192)
  const match = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text.replace(/^﻿/, ''))
  const line = match?.[1]?.split(/\r?\n/).find((entry) => entry.startsWith('license:'))
  return (
    line
      ?.slice('license:'.length)
      .trim()
      .replace(/^["']|["']$/g, '') || undefined
  )
}

type Held = {
  preview: SkillPreview
  dispose: () => Promise<void>
  timer: ReturnType<typeof setTimeout>
  handle: Awaited<ReturnType<SkillsUpstream['resolveSource']>> | undefined
  upstream: SkillsUpstream
}

export type SkillPreviewService = Readonly<{
  preview(
    input: Readonly<{ source: string; ref?: string; signal?: AbortSignal }>
  ): Promise<SkillPreview>
  get(previewId: string): SkillPreview | undefined
  /**
   * Copies the named skills of a held preview into `dir` for an install plan (#276), strictly:
   * a skill holding a link or a name declared twice in the source is refused, never followed or
   * picked. Returns each skill's staged folder by the name it was installed under.
   */
  stage(
    previewId: string,
    input: Readonly<{
      names: readonly string[]
      dir: string
      rename?: Readonly<Record<string, string>>
      signal?: AbortSignal
    }>
  ): Promise<ReadonlyMap<string, string>>
  disposeAll(): Promise<void>
}>

export function createSkillPreviewService(
  input: Readonly<{
    upstream: () => Promise<SkillsUpstream>
    git?: RunGit
    now?: () => number
    ttlMs?: number
    stagingRoot?: string
  }>
): SkillPreviewService {
  const now = input.now ?? Date.now
  const ttl = input.ttlMs ?? SKILL_PREVIEW_TTL_MS
  const held = new Map<string, Held>()

  const release = async (previewId: string) => {
    const entry = held.get(previewId)
    if (!entry) return
    held.delete(previewId)
    clearTimeout(entry.timer)
    await entry.dispose().catch(() => {})
  }

  return {
    async preview({ source, ref, signal }) {
      const kind = classifyPreviewSource(source)
      if (kind === 'local' && ref) throw new SkillError('unsafe-path', 'a local source has no ref')
      const git = kind === 'local' ? undefined : parseGitSource(source, kind)
      const upstream = await input.upstream()
      const staging = await mkdtemp(join(input.stagingRoot ?? tmpdir(), 'adea-skills-preview-'))
      const warnings: string[] = []
      const warn = (warning: string) => {
        if (warnings.length < 64) warnings.push(warning)
      }
      let handle: Awaited<ReturnType<SkillsUpstream['resolveSource']>> | undefined
      const dispose = async () => {
        await handle?.dispose().catch(() => {})
        await rm(staging, { recursive: true, force: true })
      }
      try {
        let folder: string | undefined = source
        let pinned: Awaited<ReturnType<typeof fetchGitSource>> | undefined
        if (git) {
          const checkout = join(staging, 'source')
          try {
            pinned = await fetchGitSource(git, {
              dir: checkout,
              ...(ref ? { ref } : {}),
              ...(input.git ? { git: input.git } : {}),
              ...(signal ? { signal } : {}),
            })
          } catch (error) {
            if (signal?.aborted) throw new SkillError('cancelled', 'preview was cancelled')
            throw error instanceof SkillError ? error : gitFailure(error)
          }
          folder = await checkoutFolder(checkout, git.subpath)
        }
        // Skill paths stay relative to the repository root, as upstream's own clone reports them.
        const repoPath = (path: string | undefined) =>
          path === undefined || !git?.subpath
            ? path
            : path === '.'
              ? git.subpath
              : `${git.subpath}/${path}`
        // Submodule folders inside `folder`, or holding it: the checkout left them empty.
        const gitlinksAt = (path: string) =>
          (pinned?.gitlinks ?? []).filter(
            (link) =>
              path === '.' ||
              link === path ||
              link.startsWith(`${path}/`) ||
              path.startsWith(`${link}/`)
          )
        const root = git?.subpath ?? '.'
        try {
          if (folder === undefined)
            throw new SkillError('upstream', `${root} is not in the repository`)
          handle = await upstream.resolveSource(folder, {
            cwd: staging,
            ...(signal ? { signal } : {}),
            onWarning: (warning) => warn(String(warning.code)),
          })
        } catch (error) {
          const empty =
            error instanceof SkillError || upstream.isDiagnostic(error, 'SKILLS_NO_VALID_SKILLS')
          if (!empty || gitlinksAt(root).length === 0) throw error
          warn(SUBMODULES_NOT_FETCHED)
        }
        const skills: SkillPreviewSkill[] = []
        if (handle) {
          // Copy every skill into the private staging folder; nothing reaches a harness folder.
          const installed = await upstream.installSkills(handle, {
            cwd: staging,
            scope: 'project',
            agents: ['universal'],
            mode: 'copy',
            lockfile: false,
            duplicates: 'first',
            symlinks: 'follow',
            ...(signal ? { signal } : {}),
            onWarning: (warning) => warn(String(warning.code)),
          })
          for (const failure of installed.failed.slice(0, 32))
            warn(`${failure.code}: ${failure.skill}`)
          const byName = new Map(installed.installed.map((target) => [target.skill, target.path]))
          for (const skill of handle.skills.slice(0, 256)) {
            const staged = byName.get(skill.name)
            if (!staged) continue
            const path = repoPath(skill.path)
            if (path !== undefined && gitlinksAt(path).length > 0)
              warn(`${skill.name}: ${SUBMODULES_NOT_FETCHED}`)
            const files = await readSkillTree(staged)
            if (files === 'budget') {
              warn(`too large: ${skill.name}`)
              continue
            }
            const skillMd = files.find((file) => file.path === 'SKILL.md')
            const front = skillMd
              ? parseSkillFrontmatter(Buffer.from(skillMd.bytes).toString('utf8', 0, 8192))
              : {}
            skills.push({
              name: skill.name.slice(0, 128),
              ...(front.description ? { description: front.description } : {}),
              path: (path ?? basename(staged)).slice(0, 4096),
              digest: skillDigest(files),
              fileCount: files.length,
              hasScripts: hasScripts(files),
              license: detectLicense(files, licenseField(skillMd)),
            })
          }
        }
        const previewId = randomUUID()
        const commit = pinned?.commit ?? handle?.source.commit
        // A Git preview records the ref asked for, or the commit it was pinned to.
        const pinRef = git ? (ref ?? git.ref ?? commit) : handle?.source.ref
        const subpath = git ? git.subpath : handle?.source.subpath
        const preview: SkillPreview = {
          previewId,
          source: {
            input: source.slice(0, 512),
            type: git?.type ?? handle?.source.type ?? 'local',
            url: (git?.url ?? handle?.source.url ?? source).slice(0, 4096),
            ...(pinRef ? { ref: pinRef.slice(0, 512) } : {}),
            ...(commit ? { commit } : {}),
            ...(subpath ? { subpath: subpath.slice(0, 512) } : {}),
          },
          ...(commit ? { commit } : {}),
          skills,
          duplicates: (handle?.skills ?? [])
            .filter((skill) => skill.duplicates && skill.duplicates.length > 0)
            .slice(0, 256)
            .map((skill) => ({
              name: skill.name.slice(0, 128),
              paths: skill.duplicates!.slice(0, 64).map((path) => repoPath(path) ?? path),
            })),
          warnings: warnings.map((warning) => warning.slice(0, 512)),
          expiresAt: new Date(now() + ttl).toISOString(),
        }
        while (held.size >= PREVIEWS_MAX) await release(held.keys().next().value!)
        const timer = setTimeout(() => void release(previewId), ttl)
        timer.unref?.()
        held.set(previewId, { preview, dispose, timer, handle, upstream })
        return preview
      } catch (error) {
        await dispose()
        if (signal?.aborted) throw new SkillError('cancelled', 'preview was cancelled')
        if (error instanceof SkillError) throw error
        if (upstream.isDiagnostic(error)) throw new SkillError('upstream', error.message)
        throw new SkillError('upstream', error instanceof Error ? error.message : String(error))
      }
    },
    get(previewId) {
      const entry = held.get(previewId)
      return entry && Date.parse(entry.preview.expiresAt) > now() ? entry.preview : undefined
    },
    async stage(previewId, { names, dir, rename, signal }) {
      const entry = held.get(previewId)
      if (!entry || Date.parse(entry.preview.expiresAt) <= now())
        throw new SkillError('stale-plan', 'the preview expired; preview the source again')
      // Upstream reads an empty list as every skill in the source.
      const handle = entry.handle
      if (names.length === 0 || !handle)
        throw new SkillError('conflict', 'choose at least one skill')
      try {
        const result = await entry.upstream.installSkills(handle, {
          cwd: dir,
          scope: 'project',
          agents: ['universal'],
          mode: 'copy',
          lockfile: false,
          duplicates: 'error',
          symlinks: 'reject',
          skills: names,
          ...(rename ? { rename } : {}),
          ...(signal ? { signal } : {}),
        })
        const failure = result.failed[0]
        if (failure) throw new SkillError('upstream', `${failure.skill}: ${failure.message}`)
        return new Map(result.installed.map((target) => [target.skill, target.path]))
      } catch (error) {
        if (signal?.aborted) throw new SkillError('cancelled', 'cancelled')
        if (error instanceof SkillError) throw error
        if (entry.upstream.isDiagnostic(error, 'SKILLS_SKILL_CONTAINS_SYMLINKS'))
          throw new SkillError('unsafe-path', error.message)
        if (entry.upstream.isDiagnostic(error, 'SKILLS_DUPLICATE_SKILL_NAME'))
          throw new SkillError('conflict', error.message)
        throw new SkillError('upstream', error instanceof Error ? error.message : String(error))
      }
    },
    async disposeAll() {
      await Promise.all([...held.keys()].map(release))
    },
  }
}
