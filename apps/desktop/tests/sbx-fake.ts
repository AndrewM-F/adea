// The scripted `sbx` the Sandbox suites share (adea#329): sandboxes, their states, guest panes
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
  /** Whether the guest answers the login shell probe. */
  shellProbe?: 'answers' | 'fails'
  /** The guest's clone path (G9: the host workspace path on Linux). */
  guestTop?: string
  forgeClone?: 'ok' | 'refused' | 'blocked'
  /** Whether installing ADEA's shell wrapper in the guest works. */
  wrapperInstall?: 'ok' | 'fails'
  /** Answers a guest `sh -c` script the fake does not script itself (the guest bridge's reads). */
  guest?: (script: string, args: readonly string[], stdin?: string) => SbxResult | undefined
  /** The `mounts` `sbx ls --json` lists for every sandbox; `null` leaves the field out. */
  mounts?: unknown
  /** The hosts Docker's own policy allows every sandbox; `null` makes the policy unreadable. */
  allowed?: readonly string[] | null
  /** Whether `sbx policy deny` is accepted, and then really in the policy. */
  denies?: 'ok' | 'refused' | 'ignored'
}

const DEFAULT_ALLOWED = [
  'api.anthropic.com:443',
  'platform.claude.com:443',
  'mcp-proxy.anthropic.com:443',
  '**.github.com:443',
]

/** A scripted `sbx`: sandboxes, their states, guest panes and published ports. */
export function fakeSbx(options: FakeOptions = {}) {
  const sandboxes = new Map<
    string,
    {
      state: 'running' | 'stopped'
      /** ADEA's shell wrapper as the guest installed it last. */
      wrapper?: { version: string; key: string; pane: string }
      ports: Set<string>
      /** A changed tracked file in the guest. */
      dirty: boolean
      /** Untracked (not ignored) guest files. */
      untracked: string[]
      /** Files a script staged with `git add` (no longer untracked: `ls-files --others` skips them). */
      staged: string[]
      /** Commits after the start; by default one while dirty, as before. */
      commits?: number
      /** Guest export scripts that fail (the guest answers, the export does not). */
      failing: Set<'status' | 'changes' | 'untracked'>
    }
  >()
  const calls: string[][] = []
  /** Hosts denied for one sandbox (`sbx policy deny network --sandbox`). */
  const denied = new Map<string, string[]>()
  const guestScripts: { script: string; args: string[] }[] = []
  /** Interactive `sbx exec -it` runs: a pane's shell, with the environment it was given. */
  const panes: { name: string; env: string[]; command: string[] }[] = []
  const run: SbxRun = async (args, runOptions) => {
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
            ...(options.mounts === null
              ? {}
              : {
                  mounts: options.mounts ?? ['/base:/run/sandbox/source:ro'],
                }),
            workspaces: ['/base'],
            created_at: '2026-12-07T02:00:00Z',
            ...(box.state === 'running' ? { detached: true } : {}),
          }))
        )
      )
    }
    if (verb === 'policy') {
      // The shape of `sbx policy ls --json` on a device (sbx 0.56.0).
      const rule = (decision: string, resources: readonly string[], reach: string) => ({
        id: `rule-${reach}`,
        scope: reach,
        applies_to: reach === 'global' ? 'all' : reach,
        resource_type: 'network',
        decision,
        resources,
        status: 'active',
      })
      if (rest[0] === 'ls') {
        if (options.allowed === null) return fail('policy store is locked')
        return ok(
          JSON.stringify({
            rules: [
              rule('allow', options.allowed ?? DEFAULT_ALLOWED, 'global'),
              { ...rule('allow', ['**'], 'global'), resource_type: 'filesystem' },
              ...[...denied].map(([name, hosts]) => rule('deny', hosts, `sandbox:${name}`)),
              rule('deny', ['**'], 'global'),
            ],
          })
        )
      }
      if (options.denies === 'refused') return fail('policy is managed')
      const name = rest[rest.indexOf('--sandbox') + 1]!
      if (options.denies !== 'ignored')
        denied.set(name, [...(denied.get(name) ?? []), ...rest.at(-1)!.split(',')])
      return ok()
    }
    if (verb === 'create') {
      const name = rest[rest.indexOf('--name') + 1]!
      // sbx 0.55 starts a sandbox as it creates it (checked on omarchy, Dec 11).
      sandboxes.set(name, {
        state: 'running',
        ports: new Set(),
        dirty: false,
        untracked: [],
        staged: [],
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
      // Flags first (`-it`, `-e KEY=VALUE`, `-w DIR`), then the sandbox and its command.
      let at = 0
      const env: string[] = []
      while (rest[at]?.startsWith('-')) {
        const flag = rest[at]!
        if (flag === '-e' || flag === '-w') {
          if (flag === '-e') env.push(rest[at + 1]!)
          at += 2
        } else at += 1
      }
      const name = rest[at]!
      const box = sandboxes.get(name)
      if (!box) return fail('no such sandbox')
      // Exec starts a stopped sandbox first.
      box.state = 'running'
      const command = rest.slice(at + 1)
      if (rest[0] === '-it') {
        panes.push({ name, env, command })
        return ok()
      }
      const top = options.guestTop ?? '/home/agent/workspace/base'
      if (command.join(' ') === 'git rev-parse --show-toplevel') return ok(`${top}\n`)
      const [, , script = '', , ...scriptArgs] = command
      guestScripts.push({ script, args: scriptArgs })
      // The checkout scripts print the login shell in the same call; a guest that cannot answer
      // its login shell probe fails them.
      const selection = (sha: string, path: string) =>
        options.shellProbe === 'fails'
          ? fail('sbx: the sandbox did not answer', 125)
          : ok(`ADEA_LOGIN_SHELL=/bin/bash\n${sha}\n${path}\n`)
      if (script.includes('git fetch -q "$3"') && script.includes('ADEA_LOGIN_SHELL='))
        return selection('a'.repeat(40), top)
      // Folder and worktree sandboxes: the mount is the working folder, at its host path.
      if (script.includes('safe.directory')) return selection('c'.repeat(40), scriptArgs[0]!)
      if (script.includes('git clone')) {
        if (options.forgeClone === 'refused')
          return fail('fatal: could not read Username for https://gitlab.example', 128)
        if (options.forgeClone === 'blocked')
          return fail('fatal: unable to access: The requested URL returned error: 403', 128)
        return selection('b'.repeat(40), '/home/agent/workspace/workspace')
      }
      if (script.includes('getent passwd'))
        return options.shellProbe === 'fails'
          ? fail('sbx: the sandbox did not answer', 125)
          : ok('/bin/bash\n')
      if (script.includes('base64 -d > "$dir/bash/init.bash"')) {
        if (options.wrapperInstall === 'fails') return fail('base64: not found', 127)
        box.wrapper = { version: scriptArgs[0]!, key: scriptArgs[3]!, pane: scriptArgs[4]! }
        return ok('/home/agent\n')
      }
      if (script.startsWith('cd "$1" && git rev-parse --show-toplevel')) return ok(`${top}\n`)
      if (script.includes('format-patch')) return ok('Subject: [PATCH] s1\n')
      if (script.includes('git diff')) {
        if (box.failing.has('changes')) return fail('fatal: unable to write index', 128)
        // `git add -A` stages every untracked file: the guest's index changes, as on a device.
        if (script.includes('git add -A')) box.staged.push(...box.untracked.splice(0))
        const files = [...(box.dirty ? ['x'] : []), ...box.staged]
        return ok(files.map((file) => `diff --git a/${file} b/${file}\n`).join(''))
      }
      if (script.includes('git ls-files --others')) {
        if (box.failing.has('untracked')) return fail('tar: not found', 127)
        // A real tar of what is untracked now: with nothing listed, tar still writes an archive.
        return ok(
          ustar(box.untracked.map((file) => [file, `content of ${file}\n`])).toString('base64')
        )
      }
      if (script.includes('git status --porcelain --untracked-files=all && echo')) {
        if (box.failing.has('status')) return fail('fatal: not a git repository', 128)
        const lines = [...(box.dirty ? [' M x'] : []), ...box.untracked.map((file) => `?? ${file}`)]
        const commits = box.commits ?? (box.dirty ? 1 : 0)
        return ok(`${lines.map((line) => `${line}\n`).join('')}@@\n${commits}\n`)
      }
      // No other branch, stash or merge in the guest.
      if (script.includes('git rev-list -g refs/stash')) return ok('0 0\n')
      // No submodule either.
      if (script.includes('^160000')) return ok()
      const scripted = options.guest?.(script, scriptArgs, runOptions?.stdin)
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
    panes,
    sandboxes,
    /** `sbx daemon restart`: every sandbox stops, and every guest shell with it. */
    daemonRestart() {
      for (const box of sandboxes.values()) box.state = 'stopped'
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
    if (args[0] === 'rev-parse' && args.includes('--git-common-dir'))
      return { exitCode: 0, stdout: `${cwd}/.git\n`, stderr: '' }
    return { exitCode: 0, stdout: '', stderr: '' }
  }
  return { run, calls, refs }
}

/** A ustar archive of `entries` (path, text), as `tar -cf` writes one, ending in two zero blocks. */
export function ustar(entries: readonly (readonly [path: string, text: string])[]): Buffer {
  const blocks: Buffer[] = []
  for (const [path, text] of entries) {
    const body = Buffer.from(text)
    const header = Buffer.alloc(512)
    header.write(path, 0, 100, 'utf8')
    header.write('0000644\0', 100, 'ascii')
    header.write('0000000\0', 108, 'ascii')
    header.write('0000000\0', 116, 'ascii')
    header.write(`${body.byteLength.toString(8).padStart(11, '0')}\0`, 124, 'ascii')
    header.write('00000000000\0', 136, 'ascii')
    header.write('        ', 148, 'ascii')
    header.write('0', 156, 'ascii')
    header.write('ustar\0', 257, 'ascii')
    header.write('00', 263, 'ascii')
    let sum = 0
    for (const byte of header) sum += byte
    header.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 'ascii')
    blocks.push(header, body, Buffer.alloc((512 - (body.byteLength % 512)) % 512))
  }
  blocks.push(Buffer.alloc(1024))
  return Buffer.concat(blocks)
}

/** The entries of a ustar archive: each file's path and text. */
export function ustarEntries(archive: Buffer): { path: string; text: string }[] {
  const entries: { path: string; text: string }[] = []
  let at = 0
  while (at + 512 <= archive.byteLength) {
    const header = archive.subarray(at, at + 512)
    if (header.every((byte) => byte === 0)) break
    const path = header.subarray(0, 100).toString('utf8').replace(/\0.*$/s, '')
    const size = Number.parseInt(header.subarray(124, 136).toString('ascii'), 8)
    entries.push({ path, text: archive.subarray(at + 512, at + 512 + size).toString('utf8') })
    at += 512 + Math.ceil(size / 512) * 512
  }
  return entries
}
