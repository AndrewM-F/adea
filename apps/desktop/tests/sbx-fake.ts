// The scripted `sbx` the Sandbox suites share (adea#329): sandboxes, their states, guest tmux
// sessions, published ports and guest scripts, shaped after what device runs of sbx 0.55.0 showed.
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import type { HostGit } from '../shell/src/dev-runtime/execution/sandbox/provider'
import type { SbxResult, SbxRun } from '../shell/src/dev-runtime/execution/sandbox/sbx'
import type { RepoRecord, WorktreeService } from '../shell/src/dev-runtime/worktrees/service'
import { git, scope } from './worktree-fixtures'

export const projectId = 'project-sbx'

const scratch: string[] = []
/** A new empty folder, removed by `cleanSbxScratch`. */
export function scratchDir(prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)))
  scratch.push(dir)
  return dir
}

/** Removes every folder `repo` and `scratchDir` made. */
export function cleanSbxScratch(): void {
  for (const dir of scratch.splice(0)) rmSync(dir, { recursive: true, force: true })
}

/** A main checkout with one commit and a linked worktree beside it. */
export function repo(): { base: string; linked: string } {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'adea-sbx-')))
  scratch.push(dir)
  const base = join(dir, 'base')
  mkdirSync(base)
  git(base, ['init', '-q', '-b', 'main'])
  writeFileSync(join(base, 'README'), 'base\n')
  git(base, ['add', 'README'])
  git(base, ['commit', '-qm', 'base'])
  const linked = join(dir, 'linked')
  git(base, ['worktree', 'add', '-q', linked, '-b', 'linked'])
  return { base, linked }
}

export function worktrees(
  root: string,
  layout?: 'bare_managed'
): Pick<WorktreeService, 'listRepos' | 'ensurePrimaryWorktree'> {
  const record = {
    id: 'repo-1',
    scope,
    kind: 'git',
    lifecycle: 'ready',
    canonicalRoot: root,
    projectIds: [projectId],
    remote: 'git@gitlab.example:team/app.git',
    ...(layout ? { layout } : {}),
  } as unknown as RepoRecord
  return {
    listRepos: () => [record],
    ensurePrimaryWorktree: async () => ({ canonicalRoot: root }) as never,
  }
}

export type FakeOptions = {
  /** What the guest's tmux check answers. */
  tmux?: 'present' | 'blocked'
  /** The guest's clone path (G9: the host workspace path on Linux). */
  guestTop?: string
  forgeClone?: 'ok' | 'refused' | 'blocked'
  /** Answers a guest `sh -c` script the fake does not script itself (the guest bridge's reads). */
  guest?: (script: string, args: readonly string[]) => SbxResult | undefined
}

/** A scripted `sbx`: sandboxes, their states, guest tmux sessions and published ports. */
export function fakeSbx(options: FakeOptions = {}) {
  const sandboxes = new Map<
    string,
    {
      state: 'running' | 'stopped'
      tmux: Set<string>
      ports: Set<string>
      /** A changed tracked file in the guest. */
      dirty: boolean
      /** Untracked (not ignored) guest files. */
      untracked: string[]
      /** Commits after the start; by default one while dirty, as before. */
      commits?: number
      /** Guest export scripts that fail (the guest answers, the export does not). */
      failing: Set<'status' | 'changes' | 'untracked'>
    }
  >()
  const calls: string[][] = []
  const guestScripts: { script: string; args: string[] }[] = []
  const run: SbxRun = async (args) => {
    calls.push([...args])
    const ok = (stdout = '') => ({ exitCode: 0, stdout, stderr: '' })
    const fail = (stderr: string, exitCode = 1) => ({ exitCode, stdout: '', stderr })
    const [verb, ...rest] = args
    if (verb === 'ls') {
      // The fields `sbx ls --json` has on a device (sbx 0.55.0); `detached` only when true.
      return ok(
        JSON.stringify(
          [...sandboxes].map(([name, box]) => ({
            name,
            id: `id-${name}`,
            agent: 'shell',
            status: box.state,
            last_used_at: '2026-12-07T03:00:00Z',
            mounts: [{ source: '/base', target: '/run/sandbox/source', read_only: true }],
            workspaces: ['/base'],
            created_at: '2026-12-07T02:00:00Z',
            ...(box.state === 'running' ? { detached: true } : {}),
          }))
        )
      )
    }
    if (verb === 'create') {
      const name = rest[rest.indexOf('--name') + 1]!
      sandboxes.set(name, {
        state: 'stopped',
        tmux: new Set(),
        ports: new Set(),
        dirty: false,
        untracked: [],
        failing: new Set(),
      })
      return ok(`created ${name}`)
    }
    if (verb === 'run') {
      const box = sandboxes.get(rest.at(-1)!)
      if (!box) return fail('no such sandbox')
      box.state = 'running'
      return ok()
    }
    if (verb === 'stop') {
      const box = sandboxes.get(rest[0]!)
      if (!box) return fail('no such sandbox')
      box.state = 'stopped'
      box.tmux.clear()
      return ok()
    }
    if (verb === 'rm') {
      sandboxes.delete(rest.at(-1)!)
      return ok()
    }
    if (verb === 'port') {
      const [action, name, spec] = rest
      const box = sandboxes.get(name!)!
      if (action === 'publish') box.ports.add(spec!)
      else box.ports.delete(spec!)
      return ok()
    }
    if (verb === 'exec') {
      const name = rest[0] === '-it' ? rest[1]! : rest[0]!
      const box = sandboxes.get(name)
      if (!box) return fail('no such sandbox')
      // Exec starts a stopped sandbox first.
      box.state = 'running'
      const command = rest.slice(rest[0] === '-it' ? 2 : 1)
      const top = options.guestTop ?? '/home/agent/workspace/base'
      if (command.join(' ') === 'git rev-parse --show-toplevel') return ok(`${top}\n`)
      if (command[0] === 'tmux') {
        box.tmux.add(command[command.indexOf('-s') + 1]!)
        return ok()
      }
      const [, , script = '', , ...scriptArgs] = command
      guestScripts.push({ script, args: scriptArgs })
      if (script.includes('/run/sandbox/source') || script.includes('git fetch -q "$4"'))
        return ok(`${'a'.repeat(40)}\n${top}\n`)
      if (script.includes('git clone')) {
        if (options.forgeClone === 'refused')
          return fail('fatal: could not read Username for https://gitlab.example', 128)
        if (options.forgeClone === 'blocked')
          return fail('fatal: unable to access: The requested URL returned error: 403', 128)
        return ok(`${'b'.repeat(40)}\n/home/agent/workspace/workspace\n`)
      }
      if (script.includes('command -v tmux'))
        return options.tmux === 'blocked'
          ? fail('E: Failed to fetch http://deb.debian.org/debian 403 Forbidden', 1)
          : ok('/bin/bash\n')
      if (script.includes('tmux ls')) return ok([...box.tmux].join('\n'))
      if (script.startsWith('cd "$1" && git rev-parse --show-toplevel')) return ok(`${top}\n`)
      if (script.includes('format-patch')) return ok('Subject: [PATCH] s1\n')
      if (script.includes('git diff --cached')) {
        if (box.failing.has('changes')) return fail('fatal: unable to write index', 128)
        const files = [...(box.dirty ? ['x'] : []), ...box.untracked]
        return ok(files.map((file) => `diff --git a/${file} b/${file}\n`).join(''))
      }
      if (script.includes('git ls-files --others')) {
        if (box.failing.has('untracked')) return fail('tar: not found', 127)
        return ok(Buffer.from(`tar:${box.untracked.join(',')}`).toString('base64'))
      }
      if (script.includes('git status --porcelain --untracked-files=all && echo')) {
        if (box.failing.has('status')) return fail('fatal: not a git repository', 128)
        const lines = [...(box.dirty ? [' M x'] : []), ...box.untracked.map((file) => `?? ${file}`)]
        const commits = box.commits ?? (box.dirty ? 1 : 0)
        return ok(`${lines.map((line) => `${line}\n`).join('')}@@\n${commits}\n`)
      }
      const scripted = options.guest?.(script, scriptArgs)
      if (scripted) return scripted
      if (script.includes('ss -ltnH'))
        return ok('LISTEN 0 511 0.0.0.0:3000 0.0.0.0:*\nLISTEN 0 5 127.0.0.1:3001 0.0.0.0:*\n')
      return fail(`unexpected guest script ${script}`)
    }
    return fail(`unexpected sbx ${args.join(' ')}`)
  }
  return {
    run,
    calls,
    guestScripts,
    sandboxes,
    /** `sbx daemon restart`: every sandbox stops, guest tmux state is lost. */
    daemonRestart() {
      for (const box of sandboxes.values()) {
        box.state = 'stopped'
        box.tmux.clear()
      }
    },
  }
}

export function hostGit() {
  const calls: string[][] = []
  const refs = ['refs/sandboxes/adea-other/main']
  const run: HostGit = async (args, cwd) => {
    calls.push([cwd, ...args])
    if (args[0] === 'for-each-ref') return { exitCode: 0, stdout: refs.join('\n'), stderr: '' }
    if (args[0] === 'fetch') return { exitCode: 0, stdout: '', stderr: '' }
    return { exitCode: 0, stdout: '', stderr: '' }
  }
  return { run, calls, refs }
}
