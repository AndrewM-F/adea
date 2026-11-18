/*
 * Folder-browse path logic for the project picker, ported from T3 Code
 * (https://github.com/pingdotgg/t3code):
 *   packages/shared/src/path.ts (incl. resolvePastedPath, Nov 2026)
 *   packages/client-runtime/src/state/projects.ts
 *   packages/client-runtime/src/state/filesystem.ts
 *   packages/client-runtime/src/operations/projects.ts
 *
 * MIT License
 *
 * Copyright (c) 2026 T3 Tools Inc.
 *
 * Permission is hereby granted, free of charge, to any person obtaining a copy
 * of this software and associated documentation files (the "Software"), to deal
 * in the Software without restriction, including without limitation the rights
 * to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
 * copies of the Software, and to permit persons to whom the Software is
 * furnished to do so, subject to the following conditions:
 *
 * The above copyright notice and this permission notice shall be included in all
 * copies or substantial portions of the Software.
 *
 * THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
 * IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
 * FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
 * AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
 * LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
 * OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
 * SOFTWARE.
 *
 * Changes from upstream: the functions the picker uses, gathered into one
 * dependency-free module (no Effect); relative (`./`) browsing is dropped
 * because the picker has no current project to resolve it against.
 */

/** One directory a `dev.project.browse` reply lists. */
export type FilesystemBrowseEntry = Readonly<{ name: string; fullPath: string }>

function isWindowsDrivePath(value: string): boolean {
  return /^[a-zA-Z]:([/\\]|$)/.test(value)
}

function isUncPath(value: string): boolean {
  return value.startsWith('\\\\')
}

function isWindowsAbsolutePath(value: string): boolean {
  return isUncPath(value) || isWindowsDrivePath(value)
}

const isWindowsPlatform = (platform: string): boolean => {
  return /^win(dows)?/i.test(platform)
}

function isRootPath(value: string): boolean {
  // Bare C: means the current directory on C, not its root; require the drive separator.
  return value === '/' || value === '\\' || /^[a-zA-Z]:[/\\]$/.test(value)
}

function trimTrailingPathSeparators(value: string): string {
  if (value.length === 0 || isRootPath(value)) {
    return value
  }
  const trimmed = value.startsWith('/') ? value.replace(/\/+$/g, '') : value.replace(/[\\/]+$/g, '')
  if (trimmed.length === 0) {
    return value
  }
  return /^[a-zA-Z]:$/.test(trimmed) ? `${trimmed}\\` : trimmed
}

function normalizeProjectPathForDispatch(value: string): string {
  return trimTrailingPathSeparators(value.trim())
}

function getAbsolutePathKind(value: string): 'unix' | 'windows' | null {
  if (isWindowsDrivePath(value) || isUncPath(value)) {
    return 'windows'
  }
  if (value.startsWith('/')) {
    return 'unix'
  }
  return null
}

function preferredPathSeparator(value: string): '/' | '\\' {
  const absolutePathKind = getAbsolutePathKind(value)
  if (absolutePathKind === 'windows') return '\\'
  if (absolutePathKind === 'unix') return '/'
  return value.includes('\\') ? '\\' : '/'
}

export function hasTrailingPathSeparator(value: string): boolean {
  return (getAbsolutePathKind(value) === 'unix' ? /\/$/ : /[\\/]$/).test(value)
}

function splitPathSegments(value: string, separator: '/' | '\\'): string[] {
  return value.split(separator === '/' ? /\/+/ : /[\\/]+/).filter(Boolean)
}

function getLastPathSeparatorIndex(value: string): number {
  if (getAbsolutePathKind(value) === 'unix') {
    return value.lastIndexOf('/')
  }
  return Math.max(value.lastIndexOf('/'), value.lastIndexOf('\\'))
}

function splitAbsolutePath(value: string): {
  root: string
  separator: '/' | '\\'
  segments: string[]
} | null {
  if (isWindowsDrivePath(value)) {
    const root = `${value.slice(0, 2)}\\`
    const segments = splitPathSegments(value.slice(root.length), '\\')
    return { root, separator: '\\', segments }
  }
  if (isUncPath(value)) {
    const segments = splitPathSegments(value, '\\')
    const [server, share, ...rest] = segments
    if (!server || !share) return null
    return {
      root: `\\\\${server}\\${share}\\`,
      separator: '\\',
      segments: rest,
    }
  }
  if (value.startsWith('/')) {
    return {
      root: '/',
      separator: '/',
      segments: splitPathSegments(value.slice(1), '/'),
    }
  }
  return null
}

function isFilesystemBrowseQuery(value: string, platform = ''): boolean {
  const allowWindowsPaths = isWindowsPlatform(platform)
  return (
    value.startsWith('/') ||
    value.startsWith('~/') ||
    (allowWindowsPaths && isWindowsAbsolutePath(value))
  )
}

export function inferProjectTitleFromPath(value: string): string {
  const normalized = normalizeProjectPathForDispatch(value)
  const absolutePath = splitAbsolutePath(normalized)
  if (absolutePath) {
    return absolutePath.segments.findLast(Boolean) ?? normalized
  }
  const segments = normalized.split(/[/\\]/)
  return segments.findLast(Boolean) ?? normalized
}

export function appendBrowsePathSegment(currentPath: string, segment: string): string {
  const separator = preferredPathSeparator(currentPath)
  return `${getBrowseDirectoryPath(currentPath)}${segment}${separator}`
}

function getBrowseLeafPathSegment(currentPath: string): string {
  const lastSeparatorIndex = getLastPathSeparatorIndex(currentPath)
  return currentPath.slice(lastSeparatorIndex + 1)
}

export function getBrowseDirectoryPath(currentPath: string): string {
  if (hasTrailingPathSeparator(currentPath)) {
    return currentPath
  }
  const lastSeparatorIndex = getLastPathSeparatorIndex(currentPath)
  return lastSeparatorIndex < 0 ? currentPath : currentPath.slice(0, lastSeparatorIndex + 1)
}

function getBrowseParentPath(currentPath: string): string | null {
  const trimmed = normalizeProjectPathForDispatch(currentPath)
  const absolutePath = splitAbsolutePath(trimmed)
  if (absolutePath) {
    if (absolutePath.segments.length === 0) return null
    if (absolutePath.segments.length === 1) return absolutePath.root
    const parentSegments = absolutePath.segments.slice(0, -1).join(absolutePath.separator)
    return `${absolutePath.root}${parentSegments}${absolutePath.separator}`
  }

  const separator = preferredPathSeparator(currentPath)
  const lastSeparatorIndex = getLastPathSeparatorIndex(trimmed)
  if (lastSeparatorIndex < 0) return null
  if (lastSeparatorIndex === 2 && /^[a-zA-Z]:/.test(trimmed)) {
    return `${trimmed.slice(0, 2)}${separator}`
  }
  return trimmed.slice(0, lastSeparatorIndex + 1)
}

function canNavigateUp(currentPath: string): boolean {
  return hasTrailingPathSeparator(currentPath) && getBrowseParentPath(currentPath) !== null
}

export function getFilesystemBrowsePath(query: string, platform = '', enabled = true) {
  const isBrowsing = enabled && isFilesystemBrowseQuery(query, platform)
  const directoryPath = isBrowsing ? getBrowseDirectoryPath(query) : ''
  const filterQuery =
    isBrowsing && !hasTrailingPathSeparator(query) ? getBrowseLeafPathSegment(query) : ''
  const parentPath = isBrowsing ? getBrowseParentPath(directoryPath) : null

  return {
    isBrowsing,
    directoryPath,
    filterQuery,
    parentPath,
    canBrowseUp: isBrowsing && canNavigateUp(directoryPath),
  }
}

export function filterFilesystemBrowseEntries(
  entries: ReadonlyArray<FilesystemBrowseEntry>,
  query: string
) {
  const lowerQuery = query.toLowerCase()
  const showHidden = query.startsWith('.')
  const visibleEntries = entries.filter(
    (entry) =>
      entry.name.toLowerCase().startsWith(lowerQuery) && (showHidden || !entry.name.startsWith('.'))
  )
  const exactEntry =
    query.length > 0 ? (visibleEntries.find((entry) => entry.name === query) ?? null) : null

  return { visibleEntries, exactEntry }
}

/** Shell-style Tab: a single match enters the directory, several extend to their common prefix. */
export function getFilesystemBrowseTabCompletion(
  visibleEntries: ReadonlyArray<FilesystemBrowseEntry>,
  filterQuery: string
): { readonly name: string; readonly isComplete: boolean } | null {
  const [first, ...rest] = visibleEntries
  if (first === undefined) return null
  if (rest.length === 0) return { name: first.name, isComplete: true }
  let prefix = Array.from(first.name)
  for (const entry of rest) {
    const characters = Array.from(entry.name)
    let length = 0
    while (
      length < prefix.length &&
      prefix[length]?.toLowerCase() === characters[length]?.toLowerCase()
    )
      length += 1
    prefix = prefix.slice(0, length)
  }
  const name = prefix.join('')
  const lowerName = name.toLowerCase()
  return lowerName.length > filterQuery.toLowerCase().length &&
    visibleEntries.every((entry) => entry.name.toLowerCase().startsWith(lowerName))
    ? { name, isComplete: false }
    : null
}

// ── packages/client-runtime/src/operations/projects.ts ─────────────────────

const REPOSITORY_SHORTHAND = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})\/[A-Za-z0-9._-]+(?:\.git)?$/

/** `owner/name` reads as a GitHub repository; Adea's public host is github.com over https. */
export function normalizePastedCloneUrl(input: string): string {
  const trimmed = input.trim()
  if (!REPOSITORY_SHORTHAND.test(trimmed)) return trimmed
  const path = trimmed.endsWith('.git') ? trimmed : `${trimmed}.git`
  return `https://github.com/${path}`
}

export function getCloneDirectoryName(repositoryOrRemoteUrl: string | null | undefined): string {
  const withoutQuery = (repositoryOrRemoteUrl ?? '').split(/[?#]/)[0]?.trim() ?? ''
  const schemeIndex = withoutQuery.indexOf('://')
  const hasHost = schemeIndex >= 0 || /^[^/\\:]+@[^/\\:]+:/.test(withoutQuery)
  const pathPart = schemeIndex >= 0 ? withoutQuery.slice(schemeIndex + '://'.length) : withoutQuery
  const segments = pathPart.split(/[/\\:]+/).filter((segment) => segment.trim().length > 0)
  if (hasHost && segments.length < 2) {
    return ''
  }

  const lastSegment = segments.at(-1)?.trim() ?? ''
  if (hasHost && segments.length === 2 && /^\d+$/.test(lastSegment)) {
    return ''
  }
  return lastSegment.endsWith('.git') ? lastSegment.slice(0, -'.git'.length) : lastSegment
}

// ── packages/shared/src/path.ts (resolvePastedPath) ─────────────────────────

function isHostPath(value: string): boolean {
  return value.startsWith('/') || isWindowsAbsolutePath(value) || value.startsWith('~/')
}

// Finder and Explorer copy a path ready for a shell: `'/a b'`, `/a\'s\ b`, or `"C:\a b"`.
const QUOTED_PATH_AT_END = /(?:'((?:[^']|'\\'')+)'|"([^"]+)")\s*$/
const SHELL_ESCAPE = /\\([\s'"\\()[\]{}<>|&;$`!*?#~^=])/g

/**
 * What a folder box holds after a change. A full path pasted into it replaces the box, even after
 * the text already there, because `~/'/a b'` would name a nested folder.
 */
export function resolvePastedPath(previous: string, next: string): string {
  const isTyping = next.startsWith(previous)
    ? next.length === previous.length + 1
    : previous.startsWith(next)
  if (isTyping) return next

  const match = QUOTED_PATH_AT_END.exec(next)
  // Text before the quote that wasn't in the box is a search, not a folder to paste after.
  if (match && previous.startsWith(next.slice(0, match.index).trimEnd())) {
    const quoted = match[1]?.replaceAll("'\\''", "'") ?? match[2] ?? ''
    if (isHostPath(quoted)) return quoted
  }

  // Without a trailing separator, `/a` then `/a/b` is a longer path, not one pasted after a folder.
  const afterFolder = /[/\\]$/.test(previous) && next.startsWith(previous)
  const path = afterFolder ? next.slice(previous.length) : next
  if (!isHostPath(path)) return next
  // `\` separates folders in Windows paths, so it only escapes in `/` and `~/` paths.
  return isWindowsAbsolutePath(path) ? path : path.replace(SHELL_ESCAPE, '$1')
}
