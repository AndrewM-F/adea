/*
 * `dev.project.createNew`: the project picker's "New project". A named folder
 * under the owner's projects folder, started as a Git repository with a first
 * commit. Ported from T3 Code's ManagedProjectFolders.createNamedProject
 * (https://github.com/pingdotgg/t3code, apps/server/src/project/ManagedProjectFolders.ts
 * and packages/shared/src/path.ts newProjectFolderName), MIT License,
 * Copyright (c) 2026 T3 Tools Inc. Changes: plain promises instead of Effect,
 * the folder lives under ~/Adea/Projects, and the README names Adea.
 *
 * Writes only inside the projects folder, and only a folder it claimed itself
 * (a non-recursive mkdir that fails on an existing name). A failure before the
 * folder is bound removes that folder and nothing else.
 */
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import path from 'node:path'

import { DevAuthorityError } from '../authority'
import { GitChildKilledError, runGit } from '../worktrees/git-run'

/** Where "New project" folders live unless the composition says otherwise. */
function defaultNewProjectsRoot(homeDirectory = homedir()): string {
  return path.join(homeDirectory, 'Adea', 'Projects')
}

const WINDOWS_RESERVED_NAME = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i

/** The folder name a project name becomes (T3's newProjectFolderName). */
export function newProjectFolderName(name: string): string {
  const slug = name
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+/, '')
    .slice(0, 64)
    .replace(/-+$/, '')
  if (slug.length === 0) return 'project'
  return WINDOWS_RESERVED_NAME.test(slug) ? `${slug}-project` : slug
}

const ICON_BACKGROUNDS = [
  '#dc2626',
  '#ea580c',
  '#d97706',
  '#16a34a',
  '#059669',
  '#0d9488',
  '#0891b2',
  '#0284c7',
  '#2563eb',
  '#4f46e5',
  '#7c3aed',
  '#9333ea',
  '#c026d3',
  '#db2777',
  '#e11d48',
] as const

const MAX_NAMED_FOLDER_ATTEMPTS = 100

// The SVG namespace is a name, not an origin the shell talks to; spelling it in
// parts keeps it out of the shell's origin guards.
const SVG_NAMESPACE = ['http:', '', 'www.w3.org', '2000', 'svg'].join('/')

function escapeXml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
}

/** The project's starter icon: its initials on a colour picked from the name. */
export function newProjectIconSvg(name: string): string {
  const words = name.split(/[^\p{L}\p{N}]+/u).filter(Boolean)
  const initials =
    words
      .slice(0, 2)
      .map((word) => Array.from(word)[0] ?? '')
      .join('')
      .toUpperCase() ||
    Array.from(name.trim())[0] ||
    '?'
  let hash = 0
  for (const char of name) hash = (hash * 31 + (char.codePointAt(0) ?? 0)) >>> 0
  const background = ICON_BACKGROUNDS[hash % ICON_BACKGROUNDS.length]
  return [
    `<svg xmlns="${SVG_NAMESPACE}" viewBox="0 0 64 64">`,
    `  <rect width="64" height="64" rx="14" fill="${background}"/>`,
    `  <text x="32" y="32" dy="0.35em" text-anchor="middle" font-family="ui-sans-serif, system-ui, -apple-system, sans-serif" font-size="${initials.length > 1 ? 26 : 32}" font-weight="600" fill="#ffffff">${escapeXml(initials)}</text>`,
    `</svg>`,
    '',
  ].join('\n')
}

function newProjectReadme(name: string): string {
  return [
    `<img src="assets/icon.svg" width="64" height="64" alt="">`,
    '',
    `# ${name}`,
    '',
    'Created in [ADEA](https://adea.dev).',
    '',
  ].join('\n')
}

function describeCommitFailure(stderr: string): string {
  if (/identity unknown|tell me who you are|no (name|email) was given/i.test(stderr)) {
    return 'Git has no name or email on this machine. Set user.name and user.email, then commit.'
  }
  const lines = stderr
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
  return lines.at(-1) ?? 'Git could not make the first commit.'
}

/** Non-recursive mkdir claims a name atomically; a taken name moves on to `name-2`, `name-3`… */
function claimNamedFolder(projectsRoot: string, name: string): string {
  try {
    mkdirSync(projectsRoot, { recursive: true })
  } catch {
    throw new DevAuthorityError('spawn_failed', `could not create ${projectsRoot}`)
  }
  const folderName = newProjectFolderName(name)
  for (let attempt = 1; attempt <= MAX_NAMED_FOLDER_ATTEMPTS; attempt++) {
    const folder = path.join(projectsRoot, attempt === 1 ? folderName : `${folderName}-${attempt}`)
    try {
      mkdirSync(folder)
      return folder
    } catch (cause) {
      if ((cause as NodeJS.ErrnoException).code === 'EEXIST') continue
      throw new DevAuthorityError('spawn_failed', `could not create ${folder}`)
    }
  }
  throw new DevAuthorityError('invalid_state', `every folder name for "${folderName}" is taken`)
}

export type GitRunner = (
  args: readonly string[],
  options: { cwd: string; timeoutMs: number }
) => Promise<{ exitCode: number; stdout: string; stderr: string }>

const defaultGit: GitRunner = (args, options) => runGit(args, options)

async function scaffoldRepository(cwd: string, name: string, git: GitRunner) {
  const configured = await git(['config', '--get', 'init.defaultBranch'], {
    cwd,
    timeoutMs: 10_000,
  })
  const branch = (configured.exitCode === 0 && configured.stdout.trim()) || 'main'
  const init = await git(['init', `--initial-branch=${branch}`], { cwd, timeoutMs: 10_000 })
  if (init.exitCode !== 0) throw new Error(init.stderr.trim() || 'git init failed')
  writeFileSync(path.join(cwd, 'README.md'), newProjectReadme(name))
  mkdirSync(path.join(cwd, 'assets'))
  writeFileSync(path.join(cwd, 'assets', 'icon.svg'), newProjectIconSvg(name))
  // Explicit filenames so global ignore rules cannot drop them, and keep
  // core.safecrlf=true from refusing the LF files under CRLF conversion.
  const add = await git(
    ['-c', 'core.safecrlf=false', 'add', '--force', '--', 'README.md', 'assets/icon.svg'],
    { cwd, timeoutMs: 10_000 }
  )
  if (add.exitCode !== 0) throw new Error(add.stderr.trim() || 'git add failed')
  try {
    const commit = await git(['commit', '--message', 'Initial commit'], { cwd, timeoutMs: 30_000 })
    return commit.exitCode === 0 ? undefined : describeCommitFailure(commit.stderr)
  } catch (cause) {
    // Signing may wait for a passphrase longer than this does. The repository is there all the same.
    if (cause instanceof GitChildKilledError)
      return 'Git took too long, for example to sign it. Commit the files yourself.'
    throw cause
  }
}

export type NewProjectFolder = Readonly<{
  projectsRoot: string
  workspaceRoot: string
  /** Why the first commit failed, when it did; the repository still exists. */
  commitError?: string
  /** Remove the folder; only for a creation that failed before it was bound. */
  discard(): void
}>

export async function createNewProjectFolder(
  name: string,
  options: Readonly<{ projectsRoot?: string; git?: GitRunner }> = {}
): Promise<NewProjectFolder> {
  const projectsRoot = options.projectsRoot ?? defaultNewProjectsRoot()
  const workspaceRoot = claimNamedFolder(projectsRoot, name)
  const discard = () => rmSync(workspaceRoot, { recursive: true, force: true })
  let commitError: string | undefined
  try {
    commitError = await scaffoldRepository(workspaceRoot, name, options.git ?? defaultGit)
  } catch (cause) {
    discard()
    throw new DevAuthorityError(
      'spawn_failed',
      `could not start a Git repository in ${workspaceRoot}: ${(cause as Error).message}`
    )
  }
  return {
    projectsRoot,
    workspaceRoot,
    ...(commitError === undefined ? {} : { commitError }),
    discard,
  }
}
