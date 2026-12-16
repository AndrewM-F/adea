import { describe, expect, test } from 'bun:test'

import {
  createFirstRunController,
  createFirstRunRuntimePort,
  projectFirstRun,
  type FirstRunFacts,
} from '../src/chat/onboarding'

const ready: FirstRunFacts = {
  harness: { state: 'ready' },
  projectReady: true,
}

describe('first-run onboarding', () => {
  test('only a refused account session asks for sign-in', () => {
    const authRequired = projectFirstRun({ ...ready, authRequired: true })
    expect(authRequired.stage).toBe('sign_in')
    expect(authRequired.actions.map((action) => action.kind)).toEqual(['sign_in'])
  })

  test('a device with no harness offers the install picker, never a forced install', () => {
    const none = projectFirstRun({ ...ready, harness: { state: 'none' } })
    expect(none.stage).toBe('harness')
    expect(none.heading).toBe('Install a harness to start')
    expect(none.actions).toEqual([{ kind: 'install_harness', label: 'Choose a harness' }])
    const checking = projectFirstRun({ ...ready, harness: { state: 'checking' } })
    expect(checking).toMatchObject({ stage: 'harness', busy: true, actions: [] })
  })

  test('does not expose harness, model, or runtime choices in the ready step', () => {
    const state = projectFirstRun(ready)
    expect(state.stage).toBe('compose')
    expect(state.actions.map((action) => action.kind)).toEqual(['start'])
    expect(JSON.stringify(state)).not.toMatch(/harness choice|model picker|runtime picker/i)
  })

  test('starts only with the canonical conversation port and keeps one retry key', async () => {
    const requests: { prompt: string; idempotencyKey: string }[] = []
    const controller = createFirstRunController({
      createConversation: async (request) => {
        requests.push(request)
        if (requests.length === 1) throw new Error('connection lost')
        return { runtimeSessionId: 'session-1' }
      },
      randomId: () => 'same-key',
    })
    await expect(controller.start('  Help me plan  ', ready)).rejects.toThrow('connection lost')
    const conversation = await controller.start('  Help me plan  ', ready)
    expect(conversation.runtimeSessionId).toBe('session-1')
    expect(requests).toEqual([
      { prompt: 'Help me plan', idempotencyKey: 'same-key' },
      { prompt: 'Help me plan', idempotencyKey: 'same-key' },
    ])
    await expect(controller.start('Different prompt', ready)).rejects.toThrow('retry')
    expect(requests).toHaveLength(2)
  })

  test('blocks launch while the harness or project is unresolved', async () => {
    const controller = createFirstRunController({
      createConversation: async () => ({ runtimeSessionId: 'unexpected' }),
    })
    for (const facts of [
      { ...ready, harness: { state: 'none' as const } },
      { ...ready, projectReady: false },
      { ...ready, authRequired: true },
    ]) {
      await expect(controller.start('Hello', facts)).rejects.toThrow()
    }
  })

  test('reads the inventory, installs by id, and launches without a harness pin', async () => {
    const operations: string[] = []
    const calls: unknown[] = []
    const scope = {
      accountId: 'account-1',
      workspaceId: 'workspace-1',
      runtimeNodeId: 'node-1',
      generation: 1,
    }
    const runtime = {
      execute: async (command: { operation: string; body: unknown }) => {
        operations.push(command.operation)
        calls.push({ operation: command.operation, body: command.body })
        return {
          ok: true,
          value:
            command.operation === 'dev.harness.preferenceReset'
              ? { items: [{ harnessInstallationId: 'inst-pi', default: true }] }
              : command.operation === 'dev.harness.inventory'
                ? { items: [] }
                : command.operation === 'dev.harness.inventoryRefresh'
                  ? { items: [{ id: 'inst-pi' }] }
                  : { state: 'installing', harnessId: 'pi' },
        }
      },
    }
    const model = {
      create: async (input: unknown) => {
        calls.push(input)
        return { runtimeSessionId: 'canonical-1' }
      },
    }
    const port = createFirstRunRuntimePort(runtime as never, scope as never, model as never, {
      projectId: 'project-1',
      repoId: 'repo-1',
      worktreeId: 'worktree-1',
      agentProfileId: 'profile-1',
      agentProfileVersion: 1,
    })
    // An empty inventory is scanned once before it says there is no harness.
    expect(await port.readHarness()).toEqual({ state: 'ready' })
    expect((await port.installHarness('pi')).state).toBe('installing')
    await port.harnessInstallStatus('pi')
    const resetPreferences = await port.resetToDefault()
    expect(operations).toEqual([
      'dev.harness.inventory',
      'dev.harness.inventoryRefresh',
      'dev.harness.install',
      'dev.harness.installStatus',
      'dev.harness.preferenceReset',
    ])
    expect(calls[2]).toEqual({ operation: 'dev.harness.install', body: { harnessId: 'pi' } })
    expect(resetPreferences[0]?.harnessInstallationId).toBe('inst-pi')
    calls.length = 0
    await port.createConversation({ prompt: 'Hello', idempotencyKey: 'create-1' })
    expect(calls).toEqual([
      {
        projectId: 'project-1',
        repoId: 'repo-1',
        worktreeId: 'worktree-1',
        agentProfileId: 'profile-1',
        agentProfileVersion: 1,
        initialPrompt: 'Hello',
        attachTerminal: true,
        idempotencyKey: 'create-1',
      },
    ])
  })

  test('without a project repository it says a repository is needed and offers to add one', () => {
    const state = projectFirstRun({ ...ready, projectReady: false })
    expect(state.stage).toBe('project')
    expect(state.heading).toBe('Add a repository to start')
    expect(state.message).toContain('Add a project')
    expect(state.actions).toEqual([{ kind: 'add_project', label: 'Add a project' }])
  })

  test('a project with a repository but no session yet offers New session, not Add a repository', () => {
    const state = projectFirstRun({ ...ready, projectReady: false, repositoryReady: true })
    expect(state.stage).toBe('project')
    expect(state.heading).toBe('Start a session')
    expect(state.actions).toEqual([{ kind: 'new_session', label: 'New session' }])
  })
})

describe('first-run onboarding never mentions or prompts for Cortana', () => {
  // Cortana is an optional add-on the owner installs from the App Library. No first-run
  // stage may name it, offer it, or make it a step, whatever the machine's state.
  const identities = ['choice', 'loading', 'guest', 'signed_in', 'auth_required'] as const
  const modelAccess = ['unknown', 'none', 'byok', 'provisioned', 'free-tier'] as const
  const harnesses: FirstRunFacts['harness'][] = [
    { state: 'checking' },
    { state: 'none' },
    { state: 'ready' },
  ]

  test('no projection of any first-run state names Cortana or offers an add-on action', () => {
    let projections = 0
    for (const identity of identities)
      for (const access of modelAccess)
        for (const harness of harnesses)
          for (const projectReady of [false, true])
            for (const agentProfileReady of [false, true]) {
              const state = projectFirstRun({
                identity,
                modelAccess: access,
                harness,
                projectReady,
                agentProfileReady,
              })
              projections++
              const shown = [
                state.heading,
                state.message,
                ...state.actions.flatMap((action) => [action.kind, action.label]),
              ].join('\n')
              expect(shown).not.toMatch(/cortana|add-on|add on/i)
            }
    expect(projections).toBe(identities.length * modelAccess.length * harnesses.length * 4)
  })

  test('the onboarding sources never reference Cortana', async () => {
    for (const file of ['index.ts', 'first-run-onboarding.tsx'])
      expect(
        await Bun.file(new URL(`../src/chat/onboarding/${file}`, import.meta.url)).text()
      ).not.toMatch(/cortana/i)
  })
})
