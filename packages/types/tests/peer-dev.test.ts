import { describe, expect, test } from 'bun:test'

import {
  directPeerUsesHarnessTimeout,
  isPeerDevRead,
  isPeerSessionReview,
  PEER_DEV_MAX_BODY_BYTES,
  parsePeerDevOctyAssertion,
  parsePeerDevRequest,
  parsePeerHello,
  parsePeerTerminalChunk,
  peerAccessAllows,
  peerDevTier,
  peerJsonBytes,
  PEER_TERMINAL_MAX_READ_BYTES,
} from '../src/peer-dev'

describe('peer Dev requests', () => {
  test('a view grant reads; only a full grant starts or continues work', () => {
    expect(peerAccessAllows('view', peerDevTier('dev.session.list')!)).toBe(true)
    expect(peerAccessAllows('view', peerDevTier('peer.terminal.read')!)).toBe(true)
    for (const operation of [
      'dev.session.create',
      'dev.terminal.create',
      'dev.session.launchHarness',
      'peer.terminal.write',
      'dev.terminal.resize',
    ]) {
      expect(peerDevTier(operation)).toBe('operate')
      expect(peerAccessAllows('view', peerDevTier(operation)!)).toBe(false)
      expect(peerAccessAllows('full', peerDevTier(operation)!)).toBe(true)
    }
  })

  test('reviewing and publishing a session needs a full grant; merging and discarding are never relayed', () => {
    for (const operation of [
      'dev.session.history',
      'dev.git.pushPlan',
      'dev.git.pushCommit',
      'dev.github.createPullRequest',
      'dev.gitlab.createPullRequest',
      'dev.gitlab.checks',
    ]) {
      expect(isPeerSessionReview(operation)).toBe(true)
      expect(peerAccessAllows('view', peerDevTier(operation)!)).toBe(false)
    }
    for (const operation of [
      'dev.github.mergeCommit',
      'dev.gitlab.mergeCommit',
      'dev.git.discardCommit',
      'dev.git.restoreCommit',
    ])
      expect(peerDevTier(operation)).toBeUndefined()
  })

  test('Octy’s access on a machine is read there; only that machine changes it', () => {
    expect(peerDevTier('dev.machine.octyGet')).toBe('read')
    expect(peerDevTier('dev.machine.octySet')).toBeUndefined()
    expect(peerDevTier('dev.machine.grantSet')).toBeUndefined()
  })

  test('an Octy assertion is exactly a key, a certificate and a signature', () => {
    const key = 'A'.repeat(43)
    const sig = 'B'.repeat(86)
    expect(parsePeerDevOctyAssertion({ v: 1, key, cert: sig, sig })).toEqual({
      v: 1,
      key,
      cert: sig,
      sig,
    })
    expect(parsePeerDevOctyAssertion({ v: 2, key, cert: sig, sig })).toBeUndefined()
    expect(parsePeerDevOctyAssertion({ v: 1, key, cert: sig, sig, extra: 1 })).toBeUndefined()
    expect(parsePeerDevOctyAssertion({ v: 1, key: 'short', cert: sig, sig })).toBeUndefined()
    expect(parsePeerDevOctyAssertion({ v: 1, key, cert: 'x', sig })).toBeUndefined()
  })

  test('a machine’s harnesses are read with a view grant and installed only with a full one', () => {
    for (const operation of ['dev.harness.inventory', 'dev.harness.installStatus'])
      expect(peerDevTier(operation)).toBe('read')
    for (const operation of [
      'dev.harness.inventoryRefresh',
      'dev.harness.install',
      'dev.harness.updateCheck',
      'dev.harness.update',
    ]) {
      expect(peerDevTier(operation)).toBe('operate')
      expect(peerAccessAllows('view', peerDevTier(operation)!)).toBe(false)
    }
    // Sign-in opens a browser on the machine it runs on, so it is never asked of another machine.
    expect(peerDevTier('dev.harness.signIn')).toBeUndefined()
  })

  test('a project on that machine: approved folders read with view, browse and bind need full', () => {
    expect(peerDevTier('dev.project.bookmarks')).toBe('read')
    for (const operation of [
      'dev.project.browse',
      'dev.project.authorizeRoot',
      'dev.project.import',
    ]) {
      expect(peerDevTier(operation)).toBe('operate')
      expect(peerAccessAllows('view', peerDevTier(operation)!)).toBe(false)
      expect(peerAccessAllows('full', peerDevTier(operation)!)).toBe(true)
    }
    // Cloning and new repositories run with the machine's own forge sign-ins, from its own window.
    for (const operation of ['dev.project.clone', 'dev.project.createNew', 'dev.project.unbind'])
      expect(peerDevTier(operation)).toBeUndefined()
  })

  test('operations that act on the asking machine, or are not listed, are never proxied', () => {
    for (const operation of [
      'dev.files.openExternal',
      'dev.project.archive',
      'dev.machine.directPair',
      'dev.peer.exec',
      'toString',
      '__proto__',
    ])
      expect(peerDevTier(operation)).toBeUndefined()
    expect(
      parsePeerDevRequest({ v: 1, operation: 'dev.files.openExternal', body: {} })
    ).toBeUndefined()
  })

  test('remote control: prompts and runs read with view, answers and follow-ups need full', () => {
    expect(peerDevTier('dev.harness.runs')).toBe('read')
    for (const operation of [
      'dev.session.answerHarnessApproval',
      'dev.session.answerHarnessQuestion',
      'dev.session.followUps',
    ]) {
      expect(peerDevTier(operation)).toBe('operate')
      expect(peerAccessAllows('view', peerDevTier(operation)!)).toBe(false)
      expect(peerAccessAllows('full', peerDevTier(operation)!)).toBe(true)
    }
  })

  test('an idempotency key is carried only when it is printable and bounded', () => {
    const base = { v: 1, operation: 'dev.session.followUps', body: {} }
    expect(parsePeerDevRequest({ ...base, idempotencyKey: 'followup-1' })).toEqual({
      ...base,
      idempotencyKey: 'followup-1',
    })
    for (const idempotencyKey of ['', 'has space', 'x'.repeat(97), 7, 'tab\there'])
      expect(parsePeerDevRequest({ ...base, idempotencyKey })).toBeUndefined()
  })

  test('a request is parsed strictly and its body is capped', () => {
    expect(parsePeerDevRequest({ v: 1, operation: 'dev.session.list', body: {} })).toEqual({
      v: 1,
      operation: 'dev.session.list',
      body: {},
    })
    expect(
      parsePeerDevRequest({ v: 1, operation: 'dev.session.list', body: {}, extra: 1 })
    ).toBeUndefined()
    expect(parsePeerDevRequest({ v: 2, operation: 'dev.session.list', body: {} })).toBeUndefined()
    expect(parsePeerDevRequest({ v: 1, operation: 'dev.session.list', body: [] })).toBeUndefined()
    expect(
      parsePeerDevRequest({
        v: 1,
        operation: 'dev.session.list',
        body: { pad: 'x'.repeat(PEER_DEV_MAX_BODY_BYTES) },
      })
    ).toBeUndefined()
    expect(
      parsePeerDevRequest({
        v: 1,
        operation: 'dev.terminal.resize',
        body: {},
        resource: { kind: 'terminal', id: 't', generation: -1 },
      })
    ).toBeUndefined()
    expect(
      parsePeerDevRequest({
        v: 1,
        operation: 'dev.terminal.resize',
        body: {},
        resource: { kind: 'terminal', id: 't', generation: 2 },
      })?.resource
    ).toEqual({ kind: 'terminal', id: 't', generation: 2 })
  })

  test('hello and terminal answers are read strictly', () => {
    const scope = {
      accountId: '00000000-0000-4000-8000-000000000001',
      workspaceId: '00000000-0000-4000-8000-000000000002',
      runtimeNodeId: '00000000-0000-4000-8000-000000000003',
    }
    expect(parsePeerHello({ scope, label: 'studio', access: 'view' })).toEqual({
      scope,
      label: 'studio',
      access: 'view',
    })
    expect(parsePeerHello({ scope, label: 'studio', access: 'admin' })).toBeUndefined()
    // The install it runs is kept when it is well formed and dropped, not refused, when it is not.
    const install = { kind: 'server', version: '0.158.0' }
    expect(parsePeerHello({ scope, label: 'studio', access: 'view', install })).toEqual({
      scope,
      label: 'studio',
      access: 'view',
      install,
    })
    expect(
      parsePeerHello({
        scope,
        label: 'studio',
        access: 'view',
        install: { kind: 'vm', version: '1' },
      })
    ).toEqual({ scope, label: 'studio', access: 'view' })
    expect(
      parsePeerHello({ scope, label: 'studio', access: 'view', install: { kind: 'desktop' } })
    ).toEqual({ scope, label: 'studio', access: 'view' })
    expect(
      parsePeerHello({ scope: { ...scope, runtimeNodeId: 'x' }, label: 's', access: 'full' })
    ).toBeUndefined()
    expect(parsePeerTerminalChunk({ sequence: '4', nextSequence: '6', data: 'aGk=' })).toEqual({
      sequence: '4',
      nextSequence: '6',
      data: 'aGk=',
    })
    expect(parsePeerTerminalChunk({ sequence: '6', nextSequence: '4', data: '' })).toBeUndefined()
    expect(
      parsePeerTerminalChunk({ sequence: '0', nextSequence: '0', data: '', closed: 'gone' })
    ).toBeUndefined()
  })
})

const waits = (operation: string, body: Record<string, unknown> = {}) =>
  directPeerUsesHarnessTimeout({ v: 1, operation, body } as never)

describe('asking a machine again after a lost answer', () => {
  test('is safe for anything that only reads, and never for a change', () => {
    for (const operation of [
      'dev.session.list',
      'dev.files.read',
      'dev.git.status',
      'dev.git.diff',
      'dev.resources.processes',
    ])
      expect({ operation, read: isPeerDevRead(operation) }).toEqual({ operation, read: true })
    for (const operation of [
      'dev.git.commit',
      'dev.git.pushCommit',
      'dev.session.create',
      'dev.session.followUps',
      'dev.terminal.create',
      'peer.sync.apply',
      'peer.sync.delete',
      'peer.terminal.write',
      'constructor',
      'dev.unknown',
    ])
      expect({ operation, read: isPeerDevRead(operation) }).toEqual({ operation, read: false })
  })

  test('waits as long as an agent needs to start, and briefly for a plain read', () => {
    for (const operation of [
      'dev.session.launchHarness',
      'dev.session.wake',
      'dev.worktree.create',
      'dev.git.commit',
      'peer.placement.start',
      'peer.sync.bundle',
      'dev.harness.inventoryRefresh',
    ])
      expect({ operation, waits: waits(operation) }).toEqual({ operation, waits: true })
    expect(waits('dev.session.list')).toBe(false)
    expect(waits('dev.harness.inventoryRefresh', { probe: 'none' })).toBe(false)
  })
})

test('a body that cannot be written as JSON is over every limit, never under it', () => {
  expect(peerJsonBytes({ text: 'é' })).toBe(13)
  const loop: Record<string, unknown> = {}
  loop.self = loop
  for (const body of [loop, { size: 1n }]) {
    expect(peerJsonBytes(body)).toBe(Number.POSITIVE_INFINITY)
    expect(parsePeerDevRequest({ v: 1, operation: 'dev.session.list', body })).toBeUndefined()
  }
})

const parsed = (value: unknown) =>
  parsePeerDevRequest({ v: 1, operation: 'dev.terminal.resize', body: {}, resource: value })

test('a resource names exactly one kind, id and generation', () => {
  const resource = { kind: 'terminal', id: 't', generation: 2 }
  expect(parsed(resource)?.resource).toEqual(resource)
  for (const value of [
    'terminal',
    { ...resource, extra: 1 },
    { kind: 'terminal', id: 't' },
    { ...resource, kind: 'Terminal' },
    { ...resource, id: '' },
    { ...resource, id: 'x'.repeat(257) },
    { ...resource, generation: 1.5 },
  ])
    expect(parsed(value)).toBeUndefined()
})

test('a terminal answer that is malformed or over the read limit is refused', () => {
  const chunk = { sequence: '0', nextSequence: '1', data: 'aGk=' }
  expect(parsePeerTerminalChunk({ ...chunk, closed: 'exited' })).toEqual({
    ...chunk,
    closed: 'exited',
  })
  for (const value of [
    null,
    { ...chunk, sequence: '01' },
    { ...chunk, nextSequence: 1 },
    { ...chunk, data: 'not base64!' },
    { ...chunk, data: 'A'.repeat(PEER_TERMINAL_MAX_READ_BYTES * 2) },
  ])
    expect(parsePeerTerminalChunk(value)).toBeUndefined()
})
