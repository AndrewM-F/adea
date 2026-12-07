// Path containment that holds on every platform.
//
// `path.relative` answers with the platform's separator, so a check for `'../'` only works on
// POSIX: on Windows a sibling folder reads `..\\adea-worktrees\\proj2`, which does not start with
// `'../'` and was taken for a child. Windows paths are also case-insensitive, and a path on another
// drive has no relative form at all (`path.win32.relative` returns it absolute). Every containment
// question in the shell goes through `isPathInside` with the platform's own path module.
import { posix, win32 } from 'node:path'

export type PathPlatform = NodeJS.Platform

/** The `node:path` flavour for a platform. */
export function pathApi(platform: PathPlatform = process.platform): typeof posix {
  return platform === 'win32' ? win32 : posix
}

/** `child` relative to `parent` when it is `parent` itself or below it, else undefined. */
export function relativeInside(
  parent: string,
  child: string,
  platform: PathPlatform = process.platform
): string | undefined {
  const api = pathApi(platform)
  // win32.relative compares case-insensitively and answers an absolute path across drives.
  const relativePath = api.relative(api.resolve(parent), api.resolve(child))
  if (relativePath === '') return ''
  if (api.isAbsolute(relativePath)) return undefined
  // `..name` is a valid child name; only `..` and `..` + separator escape.
  if (relativePath === '..') return undefined
  if (relativePath.startsWith(`..${api.sep}`) || relativePath.startsWith('../')) return undefined
  return relativePath
}

/** True when `child` is `parent` or below it. */
export function isPathInside(
  parent: string,
  child: string,
  platform: PathPlatform = process.platform
): boolean {
  return relativeInside(parent, child, platform) !== undefined
}

/** True when both name the same place (case-insensitive on Windows). */
export function samePath(a: string, b: string, platform: PathPlatform = process.platform): boolean {
  return relativeInside(a, b, platform) === ''
}
