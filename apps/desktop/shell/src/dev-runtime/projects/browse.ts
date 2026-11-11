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
import { readdir } from 'node:fs/promises'
import { homedir } from 'node:os'
import path from 'node:path'

import { DevAuthorityError } from '../authority'

/** The most directory names one reply carries; the picker filters by prefix as you type. */
const BROWSE_ENTRY_LIMIT = 1000

export type BrowseFoldersOptions = Readonly<{
  homeDirectory?: string
  platform?: NodeJS.Platform
  readDirectory?: (path: string, options: { withFileTypes: true }) => Promise<Dirent[]>
}>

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
): Promise<{ parentPath: string; entries: { name: string; fullPath: string }[] }> {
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
  const entries: Array<{ name: string; fullPath: string }> = []
  for (const dirent of dirents) {
    if (
      dirent.isDirectory() &&
      dirent.name.toLowerCase().startsWith(lowerPrefix) &&
      (showHidden || !dirent.name.startsWith('.'))
    ) {
      entries.push({
        name: dirent.name,
        fullPath: path.join(parentPath, dirent.name),
      })
    }
  }

  return {
    parentPath,
    entries: entries
      .toSorted((left, right) => left.name.localeCompare(right.name))
      .slice(0, BROWSE_ENTRY_LIMIT),
  }
}
