/*
 * `dev.project.browse`: the directories directly under one host path, for the
 * project picker's folder typeahead. Ported from T3 Code's
 * WorkspaceEntries.browse (https://github.com/pingdotgg/t3code,
 * apps/server/src/workspace/WorkspaceEntries.ts), MIT License,
 * Copyright (c) 2026 T3 Tools Inc. Changes: plain promises instead of Effect,
 * no relative (`./`) paths, and a bound on how many names one reply carries.
 *
 * Read-only and names only: listing a folder grants nothing. The folder a
 * person picks still goes through `dev.project.authorizeRoot`.
 */
import type { Dirent } from 'node:fs'
import { readdir, readFile, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import path from 'node:path'

import type { RedactedRemote } from '../../../../../../packages/types/src/dev-runtime'
import { DevAuthorityError } from '../authority'
import { redactRemoteUrl } from '../repos/registry-store'

/** The most directory names one reply carries; the picker filters by prefix as you type. */
const BROWSE_ENTRY_LIMIT = 1000
/** The most remotes one checkout reports (the reply decoder's bound). */
const REMOTES_PER_ENTRY_LIMIT = 32
/** How long a link is followed for before the listing goes on without it. */
const LINK_STAT_TIMEOUT_MS = 1_000
/** A git config larger than this is not read: a checkout's own config is a few hundred bytes. */
const GIT_CONFIG_MAX_BYTES = 256 * 1024

export type BrowseFoldersOptions = Readonly<{
  homeDirectory?: string
  platform?: NodeJS.Platform
  readDirectory?: (path: string, options: { withFileTypes: true }) => Promise<Dirent[]>
  /** Also report each git checkout's configured remotes (Source control's clone detection). */
  remotes?: boolean
}>

/**
 * The `[remote "name"] url = …` entries of one git config file, in file order. A plain reader
 * of the file, never `git`: listing must stay cheap and run nothing in the folder. Keys and
 * section names are case-insensitive, values may be quoted, and comments are dropped.
 */
export function gitConfigRemotes(text: string): { name: string; url: string }[] {
  const remotes: { name: string; url: string }[] = []
  let remote: string | undefined
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim()
    if (line === '' || line.startsWith('#') || line.startsWith(';')) continue
    const section = /^\[\s*([A-Za-z0-9.-]+)(?:\s+"((?:[^"\\]|\\.)*)")?\s*\]/.exec(line)
    if (section) {
      remote =
        section[1]!.toLowerCase() === 'remote' && section[2] !== undefined
          ? section[2].replace(/\\(.)/g, '$1')
          : undefined
      continue
    }
    if (remote === undefined) continue
    const entry = /^([A-Za-z][A-Za-z0-9-]*)\s*=\s*(.*)$/.exec(line)
    if (!entry || entry[1]!.toLowerCase() !== 'url') continue
    const rawValue = entry[2]!.trim()
    const value = rawValue.startsWith('"')
      ? rawValue.slice(1, rawValue.lastIndexOf('"') > 0 ? rawValue.lastIndexOf('"') : undefined)
      : rawValue.replace(/\s[#;].*$/, '').trim()
    if (value !== '') remotes.push({ name: remote, url: value })
  }
  return remotes
}

/** The config file of the checkout at `folder`, or undefined when it is not one. A `.git` file
 *  (a linked worktree or submodule) points at its git dir, whose `commondir` holds the config. */
async function gitConfigPath(folder: string): Promise<string | undefined> {
  const dotGit = path.join(folder, '.git')
  const info = await stat(dotGit).catch(() => undefined)
  if (info?.isDirectory()) return path.join(dotGit, 'config')
  if (!info?.isFile() || info.size > 4096) return undefined
  const pointer = /^gitdir:\s*(.+)$/m.exec(await readFile(dotGit, 'utf8').catch(() => ''))
  if (!pointer) return undefined
  const gitDir = path.resolve(folder, pointer[1]!.trim())
  const common = (await readFile(path.join(gitDir, 'commondir'), 'utf8').catch(() => '')).trim()
  return path.join(common ? path.resolve(gitDir, common) : gitDir, 'config')
}

/** The checkout's remotes, redacted (user-info dropped) and de-duplicated; empty when the folder
 *  is not a checkout or its config cannot be read. */
async function checkoutRemotes(folder: string): Promise<RedactedRemote[]> {
  const config = await gitConfigPath(folder)
  if (!config) return []
  const info = await stat(config).catch(() => undefined)
  if (!info?.isFile() || info.size > GIT_CONFIG_MAX_BYTES) return []
  const text = await readFile(config, 'utf8').catch(() => '')
  const seen = new Set<string>()
  const remotes: RedactedRemote[] = []
  for (const { url } of gitConfigRemotes(text)) {
    const redacted = redactRemoteUrl(url)
    if (redacted.host === 'unknown' || redacted.ownerPath === '') continue
    const key = `${redacted.host}/${redacted.ownerPath}`.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    remotes.push(redacted)
    if (remotes.length >= REMOTES_PER_ENTRY_LIMIT) break
  }
  return remotes
}

/** Whether a link leads to a folder; one into a share that does not answer is left out. */
async function linksToFolder(link: string): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const waited = new Promise<false>((resolve) => {
    timer = setTimeout(() => resolve(false), LINK_STAT_TIMEOUT_MS)
  })
  const read = stat(link).then(
    (info) => info.isDirectory(),
    () => false
  )
  return Promise.race([read, waited]).finally(() => clearTimeout(timer))
}

function expandHomePath(value: string, homeDirectory: string): string {
  if (value === '~') return homeDirectory
  if (value.startsWith('~/') || value.startsWith('~\\'))
    return path.join(homeDirectory, value.slice(2))
  return value
}

function isWindowsAbsolutePath(value: string): boolean {
  return value.startsWith('\\\\') || /^[a-zA-Z]:([/\\]|$)/.test(value)
}

export async function browseFolders(
  partialPath: string,
  options: BrowseFoldersOptions = {}
): Promise<{
  parentPath: string
  entries: { name: string; fullPath: string; remotes?: RedactedRemote[] }[]
}> {
  const platform = options.platform ?? process.platform
  const input = partialPath.trim()
  if (platform !== 'win32' && isWindowsAbsolutePath(input))
    throw new DevAuthorityError('invalid_state', 'Windows paths are not supported on this device')
  const expanded = expandHomePath(input, options.homeDirectory ?? homedir())
  if (!path.isAbsolute(expanded))
    throw new DevAuthorityError('invalid_state', 'browse needs an absolute path or one under ~/')
  const resolvedInputPath = path.resolve(expanded)
  const endsWithSeparator = /[\\/]$/.test(input) || input === '~'
  const parentPath = endsWithSeparator ? resolvedInputPath : path.dirname(resolvedInputPath)
  const prefix = endsWithSeparator ? '' : path.basename(resolvedInputPath)

  let dirents: Dirent[]
  try {
    dirents = await (options.readDirectory ?? readdir)(parentPath, { withFileTypes: true })
  } catch (cause) {
    const code = (cause as NodeJS.ErrnoException | undefined)?.code
    if (code === 'EACCES' || code === 'EPERM') dirents = []
    else throw new DevAuthorityError('not_found', `no folder at ${parentPath}`)
  }

  const showHidden = endsWithSeparator || prefix.startsWith('.')
  const lowerPrefix = prefix.toLowerCase()
  const named = dirents.filter(
    (dirent) =>
      dirent.name.toLowerCase().startsWith(lowerPrefix) &&
      (showHidden || !dirent.name.startsWith('.'))
  )
  // A link to a folder is a folder to the person who made it (`~/code` on another disk).
  const folders = await Promise.all(
    named.map(
      (dirent) =>
        dirent.isDirectory() ||
        (dirent.isSymbolicLink() && linksToFolder(path.join(parentPath, dirent.name)))
    )
  )
  const listed = named
    .filter((_, index) => folders[index])
    .map(({ name }) => ({ name, fullPath: path.join(parentPath, name) }))
    .toSorted((left, right) => left.name.localeCompare(right.name))
    .slice(0, BROWSE_ENTRY_LIMIT)
  if (!options.remotes) return { parentPath, entries: listed }
  return {
    parentPath,
    entries: await Promise.all(
      listed.map(async (entry) => {
        const remotes = await checkoutRemotes(entry.fullPath).catch(() => [])
        return remotes.length > 0 ? { ...entry, remotes } : entry
      })
    ),
  }
}
