// Repository registry (#398 follow-up): adopt/authorize/inspect/refresh over
// the durable repo authority. Every suite uses a throwaway data dir, a real
// authorized root bookmark, and a real local git repository — no network (the
// remote probe runs against a local bare "origin").
import { describe, expect, test } from 'bun:test'
import {
  existsSync,
  mkdtempSync,
  mkdirSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import type { DevCommand, DevOperation, Repo, Scope } from '../../../packages/types/src/dev-runtime'
import { decodeDevReply } from '../../../packages/types/src/dev-runtime'
import {
  createOwnerApprovalVerifier,
  type OwnerApproval,
  type OwnerApprovalVerifier,
} from '../shell/src/dev-runtime/authority'
import { registerProjectSessionRuntime } from '../shell/src/dev-runtime/project-session/register'
import { runGit, GIT_CHILD_TIMEOUT_MS } from '../shell/src/dev-runtime/worktrees/git-run'
import {
  firstConfiguredRemote,
  redactRemoteUrl,
  registerRepoRuntime,
} from '../shell/src/dev-runtime/repos/register'
import { createRepoRegistryStore } from '../shell/src/dev-runtime/repos/registry-store'
import { createRootBookmarkAuthority } from '../shell/src/dev-runtime/roots'
import { createCredentialVault, createInMemoryVaultKeyStore } from '../shell/src/dev-runtime/vault'
import { createWorktreeService } from '../shell/src/dev-runtime/worktrees/service'

const scope: Scope = {
  accountId: '00000000-0000-4000-8000-000000000001',
  workspaceId: '00000000-0000-4000-8000-000000000002',
  runtimeNodeId: '00000000-0000-4000-8000-000000000003',
}
const foreignScope: Scope = { ...scope, workspaceId: '00000000-0000-4000-8000-000000000099' }

const repoId = '00000000-0000-4000-8000-000000000030'
const projectId = '00000000-0000-4000-8000-000000000020'

let consentSequence = 0
function approval(verifier: OwnerApprovalVerifier, action: string): OwnerApproval {
  const consent: OwnerApproval = {
    method: 'owner_dialog',
    reference: `repo-registry-consent-${++consentSequence}`,
    scope,
    issuedAt: new Date(Date.now() - 1_000).toISOString(),
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
  }
  verifier.recordIssuance(consent, scope, action)
  return consent
}

function git(dir: string, args: string[]): { stdout: string; code: number } {
  const proc = Bun.spawnSync(['git', ...args], {
    cwd: dir,
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Adea Tests',
      GIT_AUTHOR_EMAIL: 'adea@example.com',
      GIT_COMMITTER_NAME: 'Adea Tests',
      GIT_COMMITTER_EMAIL: 'adea@example.com',
      GIT_TERMINAL_PROMPT: '0',
    },
    stdout: 'pipe',
    stderr: 'pipe',
    // `bun test` runs every file on one shared thread: bound every child.
    timeout: 60_000,
  })
  return { stdout: proc.stdout.toString(), code: proc.exitCode ?? 0 }
}

/** A real local git checkout whose origin is a local bare repository, so
 *  `git ls-remote` stays fully offline. origin/HEAD is set explicitly. */
function initRepoWithOrigin(workspace: string): string {
  const origin = realpathSync(mkdtempSync(join(workspace, 'origin-')))
  git(origin, ['init', '--bare', '-b', 'main'])
  const checkout = realpathSync(mkdtempSync(join(workspace, 'checkout-')))
  git(checkout, ['init', '-b', 'main'])
  git(checkout, ['config', 'user.email', 'adea@example.com'])
  git(checkout, ['config', 'user.name', 'Adea Tests'])
  git(checkout, ['config', 'core.hooksPath', '/dev/null'])
  writeFileSync(join(checkout, 'README.md'), '# fixture\n')
  git(checkout, ['add', '.'])
  git(checkout, ['commit', '-m', 'initial'])
  git(checkout, ['remote', 'add', 'origin', origin])
  git(checkout, ['push', '-u', 'origin', 'main'])
  git(checkout, ['symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main'])
  return checkout
}

function fixture(options?: { gitRunner?: typeof runGit }) {
  const root = mkdtempSync(join(tmpdir(), 'adea-repo-registry-'))
  const dataDir = join(root, 'data')
  const workspace = join(root, 'workspace')
  mkdirSync(workspace)
  const checkout = initRepoWithOrigin(realpathSync(workspace))

  const verifier = createOwnerApprovalVerifier({ dataDir })
  const roots = createRootBookmarkAuthority({ dataDir, approvalVerifier: verifier })
  const bookmark = roots.mint({
    scope,
    label: 'Workspace',
    kind: 'repository',
    absolutePath: workspace,
    approval: approval(verifier, 'authorize a root bookmark'),
  })
  const vault = createCredentialVault({
    dataDir,
    approvalVerifier: verifier,
    // Deterministic environments never touch the OS keychain.
    credentialStore: createInMemoryVaultKeyStore(),
  })
  const credential = vault.enroll({
    scope,
    label: 'GitHub token',
    host: 'github.com',
    kind: 'github_token',
    secret: 'secret-token-value',
    approval: approval(verifier, 'enroll a credential'),
  })

  // A real project/session register supplies the import-minted bindings.
  const projectSession = registerProjectSessionRuntime({
    authority: { registerCommandProvider() {} },
    dataDir,
    scope,
  })
  projectSession.upsertProject({
    id: projectId,
    scope,
    repoIds: [repoId],
    repos: [{ repoId, rootBookmarkId: bookmark.id, canonicalRoot: checkout }],
    lifecycle: 'ready',
    version: 1,
  })

  const runtime = registerRepoRuntime({
    authority: { registerCommandProvider() {} },
    dataDir,
    scope,
    validateRootBookmark: (bookmarkId) => ({
      canonicalRoot: roots.validate({ scope, bookmarkId }).canonicalRoot,
    }),
    resolveCredentialRef: (credentialRefId) => {
      const record = vault.get({ scope, credentialRefId })
      return { id: record.id, host: record.host, state: record.state }
    },
    findRepoBindings: (candidate) => projectSession.findRepoBindings(candidate),
    ...(options?.gitRunner ? { runGit: options.gitRunner } : {}),
  })

  /** Add another project binding for a repo id (import-mints one per
   *  project), possibly naming a canonical root outside the bookmark. */
  function addBinding(
    bindingRepoId: string,
    canonicalRoot: string,
    bindingProjectId = '00000000-0000-4000-8000-000000000021'
  ): void {
    projectSession.upsertProject({
      id: bindingProjectId,
      scope,
      repoIds: [bindingRepoId],
      repos: [{ repoId: bindingRepoId, rootBookmarkId: bookmark.id, canonicalRoot }],
      lifecycle: 'ready',
      version: 1,
    })
  }

  return {
    root,
    dataDir,
    workspace,
    checkout,
    roots,
    vault,
    verifier,
    credential,
    bookmarkId: bookmark.id,
    runtime,
    addBinding,
    cleanup() {
      rmSync(root, { recursive: true, force: true })
    },
  }
}

type Fixture = ReturnType<typeof fixture>

function provider(
  fix: Fixture,
  operation: DevOperation
): (command: DevCommand) => Promise<unknown> {
  const handler = fix.runtime.providers[operation]
  if (!handler) throw new Error(`provider missing for ${operation}`)
  return handler as (command: DevCommand) => Promise<unknown>
}

function repoCommand(
  operation: DevOperation,
  body: Record<string, unknown>,
  version: number,
  commandScope: Scope = scope
): DevCommand {
  return {
    schemaVersion: 1,
    operation,
    requestId: '00000000-0000-4000-8000-0000000000c0',
    nonce: 'test-nonce',
    issuedAt: new Date().toISOString(),
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
    scope: commandScope,
    capabilities: [],
    resource: {
      kind: 'repository',
      id: (body.repoId as string) ?? repoId,
      generation: version,
    },
    body,
  } as DevCommand
}

async function adopt(fix: Fixture, version = 1, rootBookmarkId = fix.bookmarkId): Promise<Repo> {
  return (await provider(
    fix,
    'dev.repo.adopt'
  )(
    repoCommand('dev.repo.adopt', { repoId, rootBookmarkId, expectedVersion: version }, version)
  )) as Repo
}

/** Providers may throw synchronously; the thunk normalizes both shapes. */
async function expectCode(run: () => unknown, code: string): Promise<void> {
  try {
    await run()
  } catch (error) {
    const candidate = error as { code?: unknown }
    if (candidate && typeof candidate === 'object' && candidate.code === code) return
    throw new Error(`expected ${code}, got ${String(error)}`, { cause: error })
  }
  throw new Error(`expected refusal ${code}`)
}

describe('repository registry (dev.repo.*)', () => {
  test('a local master repository with no remote proves master as its default (adea#401)', async () => {
    const fix = fixture()
    try {
      // A plain `git init` on a `master` default: no remote HEAD, no configured default branch.
      git(fix.checkout, ['remote', 'remove', 'origin'])
      git(fix.checkout, ['branch', '-m', 'main', 'master'])
      git(fix.checkout, ['branch', 'feature'])
      git(fix.checkout, ['checkout', '-q', 'feature'])
      const repo = await adopt(fix)
      // Its own `master`, even while the checkout is on another branch; never a guessed `main`.
      expect(repo.defaultRef).toBe('refs/heads/master')

      // With neither `main` nor `master`, the branch the checkout is on.
      git(fix.checkout, ['branch', '-m', 'master', 'trunk'])
      git(fix.checkout, ['checkout', '-q', 'trunk'])
      git(fix.checkout, ['branch', '-D', 'feature'])
      const refreshed = (await provider(
        fix,
        'dev.repo.refresh'
      )(
        repoCommand('dev.repo.refresh', { repoId, expectedVersion: repo.version }, repo.version)
      )) as Repo
      expect(refreshed.defaultRef).toBe('refs/heads/trunk')
    } finally {
      fix.cleanup()
    }
  }, 60_000)

  test('initialize starts a repository in a plain folder and adds none of its files', async () => {
    const fix = fixture()
    try {
      rmSync(join(fix.checkout, '.git'), { recursive: true })
      const plain = await adopt(fix)
      expect(plain.kind).toBe('folder')
      const initialize = (version: number) =>
        provider(
          fix,
          'dev.repo.initialize'
        )(repoCommand('dev.repo.initialize', { repoId, expectedVersion: version }, version))
      await expectCode(() => initialize(99), 'stale_version')

      const started = (await initialize(plain.version)) as Repo
      expect(started.kind).toBe('git')
      expect(started.version).toBe(plain.version + 1)
      expect(git(fix.checkout, ['ls-files']).stdout).toBe('')
      expect(git(fix.checkout, ['status', '--porcelain']).stdout).toContain('README.md')
      await expectCode(() => initialize(started.version), 'invalid_state')
    } finally {
      fix.cleanup()
    }
  }, 60_000)

  test('initialize refuses a folder that lies in a repository', async () => {
    const fix = fixture()
    try {
      rmSync(join(fix.checkout, '.git'), { recursive: true })
      const plain = await adopt(fix)
      git(fix.workspace, ['init', '-b', 'main'])
      await expectCode(
        () =>
          provider(
            fix,
            'dev.repo.initialize'
          )(
            repoCommand(
              'dev.repo.initialize',
              { repoId, expectedVersion: plain.version },
              plain.version
            )
          ),
        'invalid_state'
      )
      expect(existsSync(join(fix.checkout, '.git'))).toBe(false)
    } finally {
      fix.cleanup()
    }
  }, 60_000)

  test('adopt proves identity, containment, and canonical git facts durably', async () => {
    const fix = fixture()
    try {
      const repo = await adopt(fix)
      expect(repo.id).toBe(repoId)
      expect(repo.kind).toBe('git')
      expect(repo.lifecycle).toBe('ready')
      expect(repo.version).toBe(1)
      expect(repo.canonicalRoot).toBe(fix.checkout)
      // The remote is redacted. The fixture's origin is a local path, so no
      // host can be proven and it redacts to `unknown` — and no credential
      // material ever reaches the DTO (the URL unit test covers host parsing).
      expect(repo.remote).toBeDefined()
      expect(repo.remote?.host).toBe('unknown')
      expect(repo.remote?.provider).toBe('other')
      expect(JSON.stringify(repo)).not.toContain('secret')
      // origin/HEAD proves the default ref through the local bare remote.
      expect(repo.defaultRef).toBe('refs/heads/main')
      expect(repo.projectIds).toEqual([projectId])
      expect(repo.gitCommonDirIdentity).toBeDefined()

      // The success reply decodes through the strict registry decoder.
      const reply = decodeDevReply({
        schemaVersion: 1,
        operation: 'dev.repo.adopt',
        requestId: '00000000-0000-4000-8000-0000000000c1',
        ok: true,
        value: repo,
        observedAt: new Date().toISOString(),
      })
      expect(reply.ok).toBe(true)
    } finally {
      fix.cleanup()
    }
  }, 60_000)

  test('adopt uses an existing local branch, not a nonlocal Git initialization default', async () => {
    const fix = fixture({
      gitRunner: (args, options) => runGit(['-c', 'init.defaultBranch=master', ...args], options),
    })
    try {
      expect(git(fix.checkout, ['symbolic-ref', '--delete', 'refs/remotes/origin/HEAD']).code).toBe(
        0
      )
      const repo = await adopt(fix)
      expect(repo.defaultRef).toBe('refs/heads/main')
      expect(git(fix.checkout, ['symbolic-ref', '--short', 'HEAD']).stdout.trim()).toBe('main')
    } finally {
      fix.cleanup()
    }
  })

  test('adopt refuses an unknown repo, a stale version, and a foreign scope', async () => {
    const fix = fixture()
    try {
      await expectCode(
        () =>
          provider(
            fix,
            'dev.repo.adopt'
          )(
            repoCommand(
              'dev.repo.adopt',
              {
                repoId: '00000000-0000-4000-8000-0000000000aa',
                rootBookmarkId: fix.bookmarkId,
                expectedVersion: 1,
              },
              1
            )
          ),
        'not_found'
      )
      await expectCode(
        () =>
          provider(
            fix,
            'dev.repo.adopt'
          )(
            repoCommand(
              'dev.repo.adopt',
              { repoId, rootBookmarkId: fix.bookmarkId, expectedVersion: 3 },
              3
            )
          ),
        'stale_version'
      )
      await expectCode(
        () =>
          provider(
            fix,
            'dev.repo.adopt'
          )(
            repoCommand(
              'dev.repo.adopt',
              { repoId, rootBookmarkId: fix.bookmarkId, expectedVersion: 1 },
              1,
              foreignScope
            )
          ),
        'unauthorized'
      )
    } finally {
      fix.cleanup()
    }
  }, 60_000)

  test('adopt refuses a binding outside the authorized root before any write', async () => {
    const fix = fixture()
    try {
      // Import-style binding whose canonical root escaped the bookmark: the
      // containment proof must refuse and leave no durable record behind.
      const escapeId = '00000000-0000-4000-8000-000000000031'
      const outside = mkdtempSync(join(tmpdir(), 'adea-repo-escape-'))
      try {
        fix.addBinding(escapeId, realpathSync(outside))
        await expectCode(
          () =>
            provider(
              fix,
              'dev.repo.adopt'
            )(
              repoCommand(
                'dev.repo.adopt',
                { repoId: escapeId, rootBookmarkId: fix.bookmarkId, expectedVersion: 1 },
                1
              )
            ),
          'unauthorized_root'
        )
      } finally {
        rmSync(outside, { recursive: true, force: true })
      }
    } finally {
      fix.cleanup()
    }
  }, 60_000)

  test('inspect reports read-only facts and refuses unadopted repos', async () => {
    const fix = fixture()
    try {
      await expectCode(
        () => provider(fix, 'dev.repo.inspect')(repoCommand('dev.repo.inspect', { repoId }, 1)),
        'invalid_state'
      )

      const repo = await adopt(fix)
      const inspection = (await provider(
        fix,
        'dev.repo.inspect'
      )(repoCommand('dev.repo.inspect', { repoId }, repo.version))) as {
        repo: Repo
        headRef?: string
        headSha?: string
        dirty: boolean
      }
      expect(inspection.repo.version).toBe(repo.version)
      expect(inspection.dirty).toBe(false)
      expect(inspection.headRef).toBe('refs/heads/main')
      expect(inspection.headSha).toMatch(/^[0-9a-f]{40}$/)

      // A dirty worktree reports dirty without mutating the record.
      writeFileSync(join(fix.checkout, 'scratch.txt'), 'dirty\n')
      const dirty = (await provider(
        fix,
        'dev.repo.inspect'
      )(repoCommand('dev.repo.inspect', { repoId }, repo.version))) as {
        dirty: boolean
        repo: Repo
      }
      expect(dirty.dirty).toBe(true)
      expect(dirty.repo.version).toBe(repo.version)

      // A stale resource generation refuses at the provider boundary.
      await expectCode(
        () =>
          provider(
            fix,
            'dev.repo.inspect'
          )(repoCommand('dev.repo.inspect', { repoId }, repo.version + 5)),
        'stale_generation'
      )
    } finally {
      fix.cleanup()
    }
  }, 60_000)

  test('authorize binds a matching credential and refuses foreign hosts', async () => {
    const fix = fixture()
    try {
      // Point origin at github.com so the credential host can match.
      git(fix.checkout, ['config', 'remote.origin.url', 'https://github.com/adea/adea.git'])
      const repo = (await provider(
        fix,
        'dev.repo.authorize'
      )(
        repoCommand(
          'dev.repo.authorize',
          { repoId, credentialRefId: fix.credential.id, expectedVersion: 1 },
          1
        )
      )) as Repo
      expect(repo.lifecycle).toBe('ready')
      expect(repo.remote?.host).toBe('github.com')
      expect(repo.version).toBe(1)

      // A credential bound to another host is an identity mismatch and the
      // record is left untouched.
      const other = fix.vault.enroll({
        scope,
        label: 'GitLab token',
        host: 'gitlab.com',
        kind: 'git_https',
        secret: 'other-secret',
        approval: approval(fix.verifier, 'enroll a credential'),
      })
      await expectCode(
        () =>
          provider(
            fix,
            'dev.repo.authorize'
          )(
            repoCommand(
              'dev.repo.authorize',
              { repoId, credentialRefId: other.id, expectedVersion: repo.version },
              repo.version
            )
          ),
        'identity_mismatch'
      )

      // An unknown credential reference refuses.
      await expectCode(
        () =>
          provider(
            fix,
            'dev.repo.authorize'
          )(
            repoCommand(
              'dev.repo.authorize',
              {
                repoId,
                credentialRefId: '00000000-0000-4000-8000-0000000000bb',
                expectedVersion: repo.version,
              },
              repo.version
            )
          ),
        'not_found'
      )
    } finally {
      fix.cleanup()
    }
  }, 60_000)

  test('refresh re-proves a reachable remote and degrades to stale offline', async () => {
    const fix = fixture()
    try {
      const adopted = await adopt(fix)
      // The local bare origin is reachable: refresh stays ready, and since
      // no fact moved, the version does not advance.
      const unchanged = (await provider(
        fix,
        'dev.repo.refresh'
      )(
        repoCommand(
          'dev.repo.refresh',
          { repoId, expectedVersion: adopted.version },
          adopted.version
        )
      )) as Repo
      expect(unchanged.lifecycle).toBe('ready')
      expect(unchanged.version).toBe(adopted.version)

      // Point origin at an unreachable path: the probe fails typed and the
      // durable record degrades to `stale` (version bump, still truthful).
      git(fix.checkout, [
        'config',
        'remote.origin.url',
        'file:///adea-repo-registry-unreachable.git',
      ])
      const stale = (await provider(
        fix,
        'dev.repo.refresh'
      )(
        repoCommand(
          'dev.repo.refresh',
          { repoId, expectedVersion: unchanged.version },
          unchanged.version
        )
      )) as Repo
      expect(stale.lifecycle).toBe('stale')
      expect(stale.version).toBe(unchanged.version + 1)

      // A stale version refuses before the record is touched.
      await expectCode(
        () =>
          provider(
            fix,
            'dev.repo.refresh'
          )(repoCommand('dev.repo.refresh', { repoId, expectedVersion: 99 }, 99)),
        'stale_version'
      )
    } finally {
      fix.cleanup()
    }
  }, 60_000)

  test('a checkout without origin proves its first configured remote', async () => {
    const fix = fixture()
    try {
      // A checkout whose only remote is named `gitlab` (no `origin`).
      git(fix.checkout, ['remote', 'rename', 'origin', 'gitlab'])
      const repo = await adopt(fix)
      expect(repo.remote).toBeDefined()
      expect(repo.defaultRef).toBe('refs/heads/main')
    } finally {
      fix.cleanup()
    }
  }, 60_000)

  test('refresh reads a remote added after a remote-less adopt', async () => {
    const fix = fixture()
    try {
      const url = git(fix.checkout, ['config', '--get', 'remote.origin.url']).stdout.trim()
      git(fix.checkout, ['remote', 'remove', 'origin'])
      const adopted = await adopt(fix)
      expect(adopted.remote).toBeUndefined()
      git(fix.checkout, ['remote', 'add', 'upstream', url])
      const refreshed = (await provider(
        fix,
        'dev.repo.refresh'
      )(
        repoCommand(
          'dev.repo.refresh',
          { repoId, expectedVersion: adopted.version },
          adopted.version
        )
      )) as Repo
      expect(refreshed.remote).toBeDefined()
      // The probe ran against `upstream`, the remote it proved.
      expect(refreshed.lifecycle).toBe('ready')
      expect(refreshed.version).toBe(adopted.version + 1)
    } finally {
      fix.cleanup()
    }
  }, 60_000)

  test('refresh follows a remote renamed after the adopt', async () => {
    // Regression: the record went on naming `origin`, so every refresh said the remote could not be
    // reached and new worktrees started from an old base for good.
    const fix = fixture()
    try {
      const adopted = await adopt(fix)
      git(fix.checkout, ['remote', 'rename', 'origin', 'upstream'])
      const refreshed = (await provider(
        fix,
        'dev.repo.refresh'
      )(
        repoCommand(
          'dev.repo.refresh',
          { repoId, expectedVersion: adopted.version },
          adopted.version
        )
      )) as Repo
      expect(refreshed.lifecycle).toBe('ready')
      const registry = createRepoRegistryStore(fix.dataDir)
      expect(registry.find(repoId)!.fetchRemote).toBe('upstream')
    } finally {
      fix.cleanup()
    }
  }, 60_000)

  test('refresh marks the record unavailable when the checkout vanishes', async () => {
    const fix = fixture()
    try {
      const adopted = await adopt(fix)
      rmSync(fix.checkout, { recursive: true, force: true })
      const unavailable = (await provider(
        fix,
        'dev.repo.refresh'
      )(
        repoCommand(
          'dev.repo.refresh',
          { repoId, expectedVersion: adopted.version },
          adopted.version
        )
      )) as Repo
      expect(unavailable.lifecycle).toBe('unavailable')
      // Inspect now reports the same truth read-only.
      const inspection = (await provider(
        fix,
        'dev.repo.inspect'
      )(repoCommand('dev.repo.inspect', { repoId }, unavailable.version))) as {
        repo: Repo
        dirty: boolean
      }
      expect(inspection.repo.lifecycle).toBe('unavailable')
      expect(inspection.dirty).toBe(false)
    } finally {
      fix.cleanup()
    }
  }, 60_000)

  test('remove drops exactly the record: the binding, the checkout, and re-adoption survive', async () => {
    const fix = fixture()
    try {
      const adopted = await adopt(fix)
      // Stale version and a foreign scope refuse before any drop.
      await expectCode(
        () =>
          provider(
            fix,
            'dev.repo.remove'
          )(repoCommand('dev.repo.remove', { repoId, expectedVersion: 99 }, 99)),
        'stale_version'
      )
      await expectCode(
        () =>
          provider(
            fix,
            'dev.repo.remove'
          )(
            repoCommand(
              'dev.repo.remove',
              { repoId, expectedVersion: adopted.version },
              adopted.version,
              foreignScope
            )
          ),
        'unauthorized'
      )
      const removed = (await provider(
        fix,
        'dev.repo.remove'
      )(
        repoCommand(
          'dev.repo.remove',
          { repoId, expectedVersion: adopted.version },
          adopted.version
        )
      )) as Repo
      // The reply is the record as it was when dropped.
      expect(removed.id).toBe(repoId)
      expect(removed.version).toBe(adopted.version)
      // The listing no longer serves it, and a second remove refuses.
      const listed = (await provider(fix, 'dev.repo.list')(repoCommand('dev.repo.list', {}))) as {
        items: Repo[]
      }
      expect(listed.items).toEqual([])
      await expectCode(
        () =>
          provider(
            fix,
            'dev.repo.remove'
          )(
            repoCommand(
              'dev.repo.remove',
              { repoId, expectedVersion: adopted.version },
              adopted.version
            )
          ),
        'not_found'
      )
      // The project binding and the checkout on disk are untouched, and the
      // honest binding-only state is re-provable: the auto-adopt seam (the
      // binding's own proof) succeeds again at version 1 — adoption runs on
      // binding/creation or an explicit command, never as a reconciler.
      expect(existsSync(join(fix.checkout, 'README.md'))).toBe(true)
      const readopted = await fix.runtime.adoptUnadopted(repoId)
      expect(readopted?.version).toBe(1)
      expect(readopted?.lifecycle).toBe('ready')
    } finally {
      fix.cleanup()
    }
  }, 60_000)

  test('the first configured remote reads from a config listing', () => {
    expect(
      firstConfiguredRemote(
        'remote.gitlab.url git@gitlab.com:adea-ai/themes.git\nremote.github.url https://github.com/adea-ai/themes\n'
      )
    ).toEqual({ name: 'gitlab', url: 'git@gitlab.com:adea-ai/themes.git' })
    expect(firstConfiguredRemote('remote.my.fork.url https://example.com/a/b')).toEqual({
      name: 'my.fork',
      url: 'https://example.com/a/b',
    })
    expect(firstConfiguredRemote('')).toBeUndefined()
  })

  test('redacted remotes preserve namespace paths and parse scp-like urls', () => {
    expect(redactRemoteUrl('https://user:token@github.com/adea/adea.git')).toEqual({
      provider: 'github',
      host: 'github.com',
      ownerPath: 'adea/adea',
      displayUrl: 'https://github.com/adea/adea',
    })
    expect(redactRemoteUrl('git@gitlab.com:group/sub/repo.git')).toEqual({
      provider: 'gitlab',
      host: 'gitlab.com',
      ownerPath: 'group/sub/repo',
      displayUrl: 'gitlab.com:group/sub/repo',
    })
    expect(redactRemoteUrl('https://git.example.com/adea.git').provider).toBe('other')
    // A port is never part of the path, whether or not the URL names a user.
    expect(redactRemoteUrl('ssh://git@gitlab.com:22/adea-ai/ade/adea.git')).toEqual({
      provider: 'gitlab',
      host: 'gitlab.com',
      ownerPath: 'adea-ai/ade/adea',
      displayUrl: 'ssh://gitlab.com/adea-ai/ade/adea',
    })
    for (const user of ['', 'me:token@'])
      expect(redactRemoteUrl(`https://${user}git.example.com:8443/acme/widgets.git`)).toEqual({
        provider: 'other',
        host: 'git.example.com:8443',
        ownerPath: 'acme/widgets',
        displayUrl: 'https://git.example.com:8443/acme/widgets',
      })
    // The hosts' SSH addresses on port 443 are the same hosts, and git takes these spellings too.
    for (const remote of [
      'ssh://git@ssh.github.com:443/acme/widgets.git',
      'github.com:acme/widgets.git',
      'git@github.com:/acme/widgets.git',
      'git@github.com:acme/widgets.git/',
      'https://github.com/acme/widgets.git/',
    ]) {
      expect(redactRemoteUrl(remote), remote).toMatchObject({
        provider: 'github',
        host: 'github.com',
        ownerPath: 'acme/widgets',
      })
    }
    // A hostless URL redacts to an `unknown` host instead of fabricating one.
    expect(redactRemoteUrl('file:///adea/unreachable.git').host).toBe('unknown')
  })
})

/** A registrar over the fixture's registry, wired to a worktree service as the shell wires it. */
function withWorktrees(fix: Fixture) {
  const service = createWorktreeService({
    dataDir: fix.dataDir,
    runtimeNodeId: scope.runtimeNodeId,
    roots: fix.roots,
  })
  const runtime = registerRepoRuntime({
    authority: { registerCommandProvider() {} },
    dataDir: fix.dataDir,
    scope,
    validateRootBookmark: (bookmarkId) => ({
      canonicalRoot: fix.roots.validate({ scope, bookmarkId }).canonicalRoot,
    }),
    resolveCredentialRef: () => {
      throw new Error('unused')
    },
    findRepoBindings: (candidate) =>
      candidate === repoId
        ? [{ repoId, rootBookmarkId: fix.bookmarkId, canonicalRoot: fix.checkout, projectId }]
        : [],
    onRepoProven: async (provenRepoId) => {
      await service.ensurePrimaryWorktree({ scope, repoId: provenRepoId })
    },
  })
  const call = (operation: DevOperation, body: Record<string, unknown>, version: number) =>
    (runtime.providers[operation] as (command: DevCommand) => Promise<unknown>)(
      repoCommand(operation, body, version)
    )
  return { service, call }
}

describe('one registry, one primary checkout record (ADR 0011)', () => {
  test('adopt creates exactly one primary worktree with the inspected branch', async () => {
    const fix = fixture()
    try {
      git(fix.checkout, ['checkout', '-q', '-b', 'feature/sidebar'])
      const { service, call } = withWorktrees(fix)
      const adopted = (await call(
        'dev.repo.adopt',
        { repoId, rootBookmarkId: fix.bookmarkId, expectedVersion: 1 },
        1
      )) as Repo
      // The worktree service reads the same registry record.
      expect(service.listRepos(scope).map((repo) => repo.id)).toEqual([repoId])
      const primaries = service.listWorktrees({ scope, repoId })
      expect(primaries).toHaveLength(1)
      expect(primaries[0]).toMatchObject({
        kind: 'primary',
        canonicalRoot: fix.checkout,
        headRef: 'refs/heads/feature/sidebar',
        projectId,
        lifecycle: 'ready',
      })

      // A later proof re-inspects the branch and never mints a second record.
      git(fix.checkout, ['checkout', '-q', '-b', 'feature/next'])
      await call('dev.repo.inspect', { repoId, refresh: true }, adopted.version)
      const after = service.listWorktrees({ scope, repoId })
      expect(after).toHaveLength(1)
      expect(after[0]!.id).toBe(primaries[0]!.id)
      expect(after[0]!.headRef).toBe('refs/heads/feature/next')

      // dev.repo.list is served from the same registry.
      const listed = (await call('dev.repo.list', {}, 0)) as { items: Repo[] }
      expect(listed.items.map((repo) => repo.id)).toEqual([repoId])
    } finally {
      fix.cleanup()
    }
  })

  test('a plain folder has a checkout without a branch, and gets its branch with Git', async () => {
    const fix = fixture()
    try {
      const parked = join(fix.workspace, 'parked.git')
      renameSync(join(fix.checkout, '.git'), parked)
      const { service, call } = withWorktrees(fix)
      const folder = (await call(
        'dev.repo.adopt',
        { repoId, rootBookmarkId: fix.bookmarkId, expectedVersion: 1 },
        1
      )) as Repo
      expect(folder.kind).toBe('folder')
      const [plain] = service.listWorktrees({ scope, repoId })
      expect(plain).toMatchObject({ kind: 'primary', canonicalRoot: fix.checkout })
      expect([plain?.branchRef, plain?.headRef, plain?.headSha]).toEqual([
        undefined,
        undefined,
        undefined,
      ])

      renameSync(parked, join(fix.checkout, '.git'))
      const seen = (await call('dev.repo.inspect', { repoId, refresh: true }, folder.version)) as {
        repo: Repo
      }
      expect(seen.repo).toMatchObject({ kind: 'git', lifecycle: 'ready' })
      expect(service.listWorktrees({ scope, repoId })).toMatchObject([
        {
          id: plain?.id,
          kind: 'primary',
          canonicalRoot: fix.checkout,
          headRef: 'refs/heads/main',
        },
      ])
    } finally {
      fix.cleanup()
    }
  })

  test('a plain folder added before folders had a checkout gets one at the next start', async () => {
    const fix = fixture()
    try {
      renameSync(join(fix.checkout, '.git'), join(fix.workspace, 'parked.git'))
      const { call } = withWorktrees(fix)
      await call(
        'dev.repo.adopt',
        { repoId, rootBookmarkId: fix.bookmarkId, expectedVersion: 1 },
        1
      )
      rmSync(join(fix.dataDir, 'dev-runtime', 'worktrees'), { recursive: true })
      const { service } = withWorktrees(fix)
      await service.interruptedCreates
      expect(service.listWorktrees({ scope, repoId })).toMatchObject([
        { kind: 'primary', canonicalRoot: fix.checkout },
      ])
    } finally {
      fix.cleanup()
    }
  })
})

describe('a project that is a folder inside a Git repository', () => {
  test('inspect names the repository it lies in, and a folder outside one names none', async () => {
    const fix = fixture()
    const parked = join(fix.workspace, 'parked.git')
    try {
      renameSync(join(fix.checkout, '.git'), parked)
      const { service, call } = withWorktrees(fix)
      const folder = (await call(
        'dev.repo.adopt',
        { repoId, rootBookmarkId: fix.bookmarkId, expectedVersion: 1 },
        1
      )) as Repo
      const outside = await call('dev.repo.inspect', { repoId, refresh: true }, folder.version)
      expect(outside).not.toHaveProperty('insideGitRoot')

      renameSync(parked, join(fix.workspace, '.git'))
      expect(
        await call('dev.repo.inspect', { repoId, refresh: true }, folder.version)
      ).toMatchObject({
        repo: { kind: 'folder' },
        insideGitRoot: fix.workspace,
      })
      // Its checkout is on the branch of the repository around it, and follows it from there.
      const branch = async () => {
        await service.followCheckouts()
        return service.listWorktrees({ scope, repoId })[0]?.headRef
      }
      expect(await branch()).toBe('refs/heads/main')
      git(fix.workspace, ['symbolic-ref', 'HEAD', 'refs/heads/other'])
      expect(await branch()).toBe('refs/heads/other')
      renameSync(join(fix.workspace, '.git'), parked)
      expect(await branch()).toBeUndefined()
    } finally {
      fix.cleanup()
    }
  })
})

describe('project/repo registry freshness discipline (#666)', () => {
  test('steady state does no subprocess work; freshness is a bounded explicit pull', async () => {
    const fix = fixture()
    try {
      // A second registrar over the same registry store, wired exactly as the
      // composition wires it, with a counting bounded git runner.
      const gitCalls: string[][] = []
      const runtime = registerRepoRuntime({
        authority: { registerCommandProvider() {} },
        dataDir: fix.dataDir,
        scope,
        validateRootBookmark: (bookmarkId) => ({
          canonicalRoot: fix.roots.validate({ scope, bookmarkId }).canonicalRoot,
        }),
        resolveCredentialRef: (credentialRefId) => {
          const record = fix.vault.get({ scope, credentialRefId })
          return { id: record.id, host: record.host, state: record.state }
        },
        findRepoBindings: (candidate) =>
          candidate === repoId
            ? [{ repoId, rootBookmarkId: fix.bookmarkId, canonicalRoot: fix.checkout, projectId }]
            : [],
        runGit: async (args, options) => {
          gitCalls.push([...args])
          return runGit(args, options)
        },
      })
      const call = (operation: DevOperation, body: Record<string, unknown>, version = 1) =>
        (runtime.providers[operation] as (command: DevCommand) => Promise<unknown>)(
          repoCommand(operation, body, version)
        )

      // Adoption does its own proof work; from here the registry is at
      // steady state.
      await call('dev.repo.adopt', { repoId, rootBookmarkId: fix.bookmarkId, expectedVersion: 1 })
      gitCalls.length = 0

      // Steady state: pull reads are record reads. No filesystem watcher, no
      // periodic probe, no subprocess between or during them.
      await call('dev.repo.list', {})
      await call('dev.repo.list', { projectId })
      // Quiet period for a negative check: a background probe or watcher would spawn git here.
      await new Promise((resolve) => setTimeout(resolve, 50))
      await call('dev.repo.list', {})
      expect(gitCalls).toEqual([])

      // Freshness is an explicit pull: the refresh runs its own bounded
      // probe set (head, upstream, dirty-state reads — its implementation
      // detail) and nothing else spawns between explicit calls.
      const listed = (await call('dev.repo.list', {})) as {
        items: { id: string; version: number }[]
      }
      const repo = listed.items[0]!
      await call(
        'dev.repo.refresh',
        { repoId: repo.id, expectedVersion: repo.version },
        repo.version
      )
      expect(gitCalls.length).toBeGreaterThan(0)
      gitCalls.length = 0
      await call('dev.repo.list', {})
      expect(gitCalls).toEqual([])

      // The bound the pull runs under is the registry's git-child window.
      expect(GIT_CHILD_TIMEOUT_MS).toBe(60_000)
    } finally {
      fix.cleanup()
    }
  })
})
