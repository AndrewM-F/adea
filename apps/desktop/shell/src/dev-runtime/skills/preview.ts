// Direct source preview (`dev.skills.preview`): fetch a Git or local source with the pinned
// upstream, copy its skills into a private staging folder, and report what installing them would
// bring: names, digests, file counts, scripts and licenses. Nothing is installed for a harness.
//
// A Git preview is always pinned to a commit. With no ref, the default branch is resolved to a
// commit first (`git ls-remote`), so the preview cannot drift. Private repositories use the
// machine's own Git credentials (credential helpers, `gh`); ADEA adds none, and errors are
// redacted. Previews expire after 10 minutes and their folders are removed.
import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, isAbsolute, join } from 'node:path'

import type {
  SkillLicense,
  SkillPreview,
  SkillPreviewSkill,
} from '../../../../../../packages/types/src/dev-runtime'

import type { SkillFile } from './digest'
import { skillDigest } from './digest'
import { SkillError } from './errors'
import { readSkillTree } from './inventory'
import { parseSkillFrontmatter } from './scan'
import { safeSkillUrl } from './search'
import type { SkillsUpstream } from './upstream'

const SKILL_PREVIEW_TTL_MS = 10 * 60_000
const PREVIEWS_MAX = 8
const LS_REMOTE_TIMEOUT_MS = 20_000
const SHA = /^[0-9a-f]{40}$/
const GIT_TYPES: ReadonlySet<string> = new Set(['github', 'gitlab', 'git'])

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

/** The repository URL `git ls-remote` can ask for the default branch. */
function remoteFor(source: string, kind: SourceKind): string | undefined {
  if (kind === 'shorthand') {
    const [owner, repo] = source.split('/')
    return `${safeSkillUrl('https://github.com')!.origin}/${owner}/${repo}.git`
  }
  if (kind !== 'git-url') return undefined
  const url = new URL(source)
  // `/owner/repo/tree/<ref>/<path>` and `/-/tree/` forms name a ref already; upstream reads it.
  if (/\/(?:-\/)?tree\//.test(url.pathname)) return undefined
  const parts = url.pathname.split('/').filter(Boolean)
  if (parts.length < 2) return undefined
  if (url.hostname === 'github.com')
    return `${url.origin}/${parts[0]}/${parts[1]!.replace(/\.git$/, '')}.git`
  return `${url.origin}/${parts.join('/').replace(/\.git$/, '')}.git`
}

export type RunGit = (args: readonly string[], signal?: AbortSignal) => Promise<string>

const runGit: RunGit = (args, signal) =>
  new Promise((resolve, reject) => {
    execFile(
      'git',
      [...args],
      {
        timeout: LS_REMOTE_TIMEOUT_MS,
        maxBuffer: 256 * 1024,
        ...(signal ? { signal } : {}),
        env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never' },
      },
      (error, stdout) => (error ? reject(error) : resolve(String(stdout)))
    )
  })

// What git and Node print when the network is the problem, not the source.
const NETWORK_FAILURE =
  /could not resolve (?:host|proxy)|failed to connect|connect tunnel failed|ssl_connect|ssl_error_syscall|connection (?:refused|reset|timed out)|network is unreachable|no route to host|operation timed out|temporary failure in name resolution|\b(?:ENOTFOUND|ECONNREFUSED|ECONNRESET|ENETUNREACH|EHOSTUNREACH|ETIMEDOUT|EAI_AGAIN)\b/i

/**
 * A failed `git ls-remote` as a skills error: `offline` only when the network failed or git timed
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

/** The commit the remote's default branch points at. */
export async function resolveDefaultCommit(
  remote: string,
  git: RunGit = runGit,
  signal?: AbortSignal
): Promise<string> {
  const out = await git(['ls-remote', '--', remote, 'HEAD'], signal)
  const sha = out.split(/\s+/)[0] ?? ''
  if (!SHA.test(sha)) throw new SkillError('upstream', 'the default branch could not be resolved')
  return sha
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
  handle: Awaited<ReturnType<SkillsUpstream['resolveSource']>>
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
      const upstream = await input.upstream()
      const remote = remoteFor(source, kind)
      let pin = ref
      try {
        if (!pin && remote) pin = await resolveDefaultCommit(remote, input.git, signal)
      } catch (error) {
        if (signal?.aborted) throw new SkillError('cancelled', 'preview was cancelled')
        throw error instanceof SkillError ? error : gitFailure(error)
      }
      const staging = await mkdtemp(join(input.stagingRoot ?? tmpdir(), 'adea-skills-preview-'))
      const warnings: string[] = []
      let handle: Awaited<ReturnType<SkillsUpstream['resolveSource']>> | undefined
      const dispose = async () => {
        await handle?.dispose().catch(() => {})
        await rm(staging, { recursive: true, force: true })
      }
      try {
        handle = await upstream.resolveSource(source, {
          cwd: staging,
          ...(pin ? { ref: pin } : {}),
          ...(signal ? { signal } : {}),
          onWarning: (warning) => {
            if (warnings.length < 64) warnings.push(String(warning.code))
          },
        })
        if (GIT_TYPES.has(handle.source.type) && !handle.source.commit)
          throw new SkillError('upstream', 'the source could not be pinned to a commit')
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
          onWarning: (warning) => {
            if (warnings.length < 64) warnings.push(String(warning.code))
          },
        })
        for (const failure of installed.failed.slice(0, 32))
          if (warnings.length < 64) warnings.push(`${failure.code}: ${failure.skill}`)
        const byName = new Map(installed.installed.map((target) => [target.skill, target.path]))
        const skills: SkillPreviewSkill[] = []
        for (const skill of handle.skills.slice(0, 256)) {
          const staged = byName.get(skill.name)
          if (!staged) continue
          const files = await readSkillTree(staged)
          if (files === 'budget') {
            warnings.push(`too large: ${skill.name}`)
            continue
          }
          const skillMd = files.find((file) => file.path === 'SKILL.md')
          const front = skillMd
            ? parseSkillFrontmatter(Buffer.from(skillMd.bytes).toString('utf8', 0, 8192))
            : {}
          skills.push({
            name: skill.name.slice(0, 128),
            ...(front.description ? { description: front.description } : {}),
            path: (skill.path ?? basename(staged)).slice(0, 4096),
            digest: skillDigest(files),
            fileCount: files.length,
            hasScripts: hasScripts(files),
            license: detectLicense(files, licenseField(skillMd)),
          })
        }
        const previewId = randomUUID()
        const commit = handle.source.commit
        const preview: SkillPreview = {
          previewId,
          source: {
            input: handle.source.input.slice(0, 512),
            type: handle.source.type,
            url: handle.source.url.slice(0, 4096),
            ...(handle.source.ref ? { ref: handle.source.ref.slice(0, 512) } : {}),
            ...(commit ? { commit } : {}),
            ...(handle.source.subpath ? { subpath: handle.source.subpath.slice(0, 512) } : {}),
          },
          ...(commit ? { commit } : {}),
          skills,
          duplicates: handle.skills
            .filter((skill) => skill.duplicates && skill.duplicates.length > 0)
            .slice(0, 256)
            .map((skill) => ({
              name: skill.name.slice(0, 128),
              paths: skill.duplicates!.slice(0, 64),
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
      if (names.length === 0) throw new SkillError('conflict', 'choose at least one skill')
      try {
        const result = await entry.upstream.installSkills(entry.handle, {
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
