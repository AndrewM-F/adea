import { describe, expect, test } from 'bun:test'

import {
  canonicalPortableJson,
  PORTABLE_EXTERNAL_DOMAIN_CLASSES,
  PORTABLE_WORKSPACE_EXPORT_EXCLUSIONS,
  PORTABLE_WORKSPACE_EXPORT_FORMAT,
  portableJsonUtf8ByteLength,
  PORTABLE_WORKSPACE_EXPORT_MAX_ISSUES,
  PORTABLE_WORKSPACE_EXPORT_MAX_RECORDS,
  portableRestorableContent,
  type PortableWorkspaceExport,
  type PortableWorkspaceExportIssue,
  upgradePortableWorkspaceContent,
  validatePortableWorkspaceExport,
} from '@adea-ai/types/portable-export'

const at = '2026-10-01T10:00:00.000Z'
const later = '2026-10-01T10:05:00.000Z'
const digest = 'a'.repeat(64)
const id = (n: number) => `00000000-0000-4000-8000-${n.toString(16).padStart(12, '0')}`

const ownerId = id(1)
const memberId = id(2)
const agentId = id(3)
const projectId = id(4)
const channelId = id(5)
const privateChannelId = id(6)
const taskId = id(7)
const messageId = id(8)
const replyId = id(9)
const deletedMessageId = id(10)
const contentRefId = id(11)
const artifactId = id(13)

/** A closed, version-2 document covering every family. */
function fixture(): PortableWorkspaceExport {
  return {
    content: {
      agents: [
        {
          agentId,
          createdAt: at,
          isWorkspaceLead: false,
          lifecycleState: 'active',
          name: 'Researcher',
          profileId: 'profile.research',
          profileRevision: 0,
          profileState: 'available',
          profileVersion: '1.0.0',
          projectId,
          revision: 0,
          roleSummary: null,
          updatedAt: at,
        },
      ],
      artifacts: [
        {
          agentId,
          artifactId,
          availabilityAtExport: 'pending',
          checksumSha256: digest,
          createdAt: at,
          filename: 'report.pdf',
          locationKind: 'runtime_node',
          mediaType: 'application/pdf',
          retentionPolicy: 'standard',
          sensitivity: 'workspace',
          sizeBytes: 2048,
          taskId,
          updatedAt: at,
          version: 1,
        },
      ],
      channels: [
        {
          agentId: null,
          channelId,
          createdAt: at,
          isPrimaryProjectChannel: true,
          kind: 'project',
          lifecycleState: 'active',
          participants: [{ kind: 'user', userId: ownerId }],
          projectId,
          sortOrder: 0,
          taskId: null,
          title: 'Project lane',
          updatedAt: at,
          version: 1,
          visibility: 'workspace',
        },
        {
          agentId: null,
          channelId: privateChannelId,
          createdAt: at,
          isPrimaryProjectChannel: false,
          kind: 'group',
          lifecycleState: 'archived',
          participants: [
            { kind: 'user', userId: ownerId },
            { agentId, kind: 'agent' },
          ],
          projectId: null,
          sortOrder: 1,
          taskId: null,
          title: 'Private group',
          updatedAt: later,
          version: 2,
          visibility: 'participants',
        },
      ],
      contentRefs: [
        {
          bodyAvailabilityAtExport: 'offline',
          bodyState: 'local_authority',
          contentRefId,
          contentType: 'message_body',
          createdAt: at,
          digestSha256: digest,
          keyVersion: 1,
          messageId: replyId,
          revision: 1,
          schemaVersion: 1,
          sensitivity: 'sensitive',
          storagePolicy: 'local_authority',
          synchronizationPolicy: 'local_only',
          taskId: null,
          updatedAt: at,
        },
      ],
      executionAttempts: [
        {
          attempt: 1,
          change: 'initial',
          createdAt: at,
          locationKind: 'local_device',
          taskId,
        },
      ],
      messages: [
        {
          artifactIds: [artifactId],
          body: {
            kind: 'sealed',
            sealed: {
              workspaceId: 'cp-workspace',
              messageId,
              field: 'body',
              ckv: 1,
              nonce: 'AAAAAAAAAAAAAAAA',
              ciphertext: 'UGxhbiB0aGUgZXhwb3J0Lg',
            },
          },
          channelId,
          channelOrder: 1,
          createdAt: at,
          deletedAt: null,
          editedAt: null,
          mentions: [{ agentId, kind: 'agent' }],
          messageId,
          replyToMessageId: null,
          sender: { kind: 'user', userId: ownerId },
          taskId,
          threadRootMessageId: null,
          updatedAt: at,
          version: 1,
        },
        {
          artifactIds: [],
          body: { kind: 'content_ref', contentRefId },
          channelId,
          channelOrder: 2,
          createdAt: later,
          deletedAt: null,
          editedAt: null,
          mentions: [],
          messageId: replyId,
          replyToMessageId: messageId,
          sender: { agentId, kind: 'agent' },
          taskId: null,
          threadRootMessageId: messageId,
          updatedAt: later,
          version: 1,
        },
        {
          artifactIds: [],
          body: { kind: 'deleted' },
          channelId,
          channelOrder: 3,
          createdAt: later,
          deletedAt: later,
          editedAt: null,
          mentions: [],
          messageId: deletedMessageId,
          replyToMessageId: null,
          sender: { kind: 'system', systemId: 'runtime-result' },
          taskId: null,
          threadRootMessageId: null,
          updatedAt: later,
          version: 2,
        },
      ],
      projects: [
        {
          createdAt: at,
          iconKey: 'folder',
          lifecycleState: 'active',
          members: [{ role: 'editor', userId: memberId }],
          name: 'Adea',
          projectId,
          sortOrder: 0,
          sourceKind: 'repository',
          updatedAt: at,
          visibility: 'members',
        },
      ],
      tasks: [
        {
          agentId,
          channelId,
          createdAt: at,
          creatorUserId: ownerId,
          kind: 'feature',
          lifecycleState: 'in_progress',
          messageId,
          objective: 'Export the workspace.',
          objectiveContentRefId: null,
          priority: 'normal',
          projectId,
          taskId,
          threadRootMessageId: messageId,
          title: 'Portable export',
          updatedAt: at,
          version: 3,
        },
      ],
      taskDependencies: [],
      users: [
        { displayName: 'Owner', userId: ownerId },
        { displayName: null, userId: memberId },
      ],
      workspace: {
        accent: 'violet',
        createdAt: at,
        logoKind: 'box',
        logoValue: null,
        name: 'Workspace',
        scene: 'work',
        updatedAt: at,
        version: 4,
        workspaceId: id(12),
      },
    },
    contentDigest: { algorithm: 'sha256', value: digest },
    exclusions: PORTABLE_WORKSPACE_EXPORT_EXCLUSIONS,
    exportedAt: later,
    exportedBy: { role: 'owner', userId: ownerId },
    format: PORTABLE_WORKSPACE_EXPORT_FORMAT,
    formatVersion: 2,
  }
}

function clone<T>(value: T): T {
  return structuredClone(value)
}

function issuesOf(value: unknown): readonly PortableWorkspaceExportIssue[] {
  const result = validatePortableWorkspaceExport(value)
  if (result.ok) throw new Error('expected the document to be rejected')
  return result.issues
}

/** A well-formed seal bound to one message. */
const boundSeal = (boundMessageId: string, field = 'body', workspaceId = 'cp-workspace') => ({
  workspaceId,
  messageId: boundMessageId,
  field,
  ckv: 1,
  nonce: 'AAAAAAAAAAAAAAAA',
  ciphertext: 'c2VhbGVk',
})

describe('portable workspace export contract', () => {
  test('artifact metadata travels without a locator, and every link closes inside the document', () => {
    const forbidden = [
      'locationRef',
      'provenance',
      'runtimeNodeId',
      'externalHarnessId',
      'executionRef',
      'sourceArtifactRef',
      'owner',
    ]
    for (const field of forbidden) {
      const leaking = clone(fixture()) as unknown as {
        content: { artifacts: Record<string, unknown>[] }
      }
      leaking.content.artifacts[0]![field] = 'ARTIFACT-LOCATOR-canary'
      expect(issuesOf(leaking).map((issue) => issue.path)).toContain(
        `document.content.artifacts[0].${field}`
      )
    }

    const dangling = clone(fixture())
    ;(dangling.content.messages[0] as { artifactIds: string[] }).artifactIds = [id(99)]
    expect(issuesOf(dangling).map((issue) => issue.path)).toContain(
      'content.messages[0].artifactIds[0]'
    )

    const repeated = clone(fixture())
    ;(repeated.content.messages[0] as { artifactIds: string[] }).artifactIds = [
      artifactId,
      artifactId,
    ]
    expect(issuesOf(repeated).map((issue) => issue.path)).toContain(
      'content.messages[0].artifactIds'
    )

    const onTombstone = clone(fixture())
    ;(onTombstone.content.messages[2] as { artifactIds: string[] }).artifactIds = [artifactId]
    expect(issuesOf(onTombstone).map((issue) => issue.path)).toContain(
      'content.messages[2].artifactIds'
    )

    const orphanTask = clone(fixture())
    ;(orphanTask.content.artifacts[0] as { taskId: string }).taskId = id(98)
    expect(issuesOf(orphanTask).map((issue) => issue.path)).toContain('content.artifacts[0].taskId')

    const duplicated = clone(fixture())
    ;(duplicated.content as { artifacts: unknown[] }).artifacts = [
      duplicated.content.artifacts[0],
      duplicated.content.artifacts[0],
    ]
    expect(issuesOf(duplicated).map((issue) => issue.path)).toContain(
      'content.artifacts[1].artifactId'
    )
  })

  test('a channel participant listed twice is a duplicate whatever its key order', () => {
    const reordered = clone(fixture())
    const group = reordered.content.channels[1] as { participants: unknown[] }
    group.participants = [...group.participants, { userId: ownerId, kind: 'user' }]
    expect(issuesOf(reordered)).toContainEqual({
      code: 'duplicate',
      message: 'is repeated',
      path: 'content.channels[1].participants',
    })
  })

  test('a body is deleted in its availability exactly when its state is deleted', () => {
    const offlineButDeleted = clone(fixture())
    ;(offlineButDeleted.content.contentRefs[0] as { bodyState: string }).bodyState = 'deleted'
    expect(issuesOf(offlineButDeleted).map((issue) => issue.path)).toContain(
      'content.contentRefs[0].bodyAvailabilityAtExport'
    )
    const unknown = clone(fixture())
    ;(
      unknown.content.contentRefs[0] as { bodyAvailabilityAtExport: string }
    ).bodyAvailabilityAtExport = 'synced'
    expect(issuesOf(unknown).map((issue) => issue.path)).toContain(
      'document.content.contentRefs[0].bodyAvailabilityAtExport'
    )
  })

  test('the restorable projection keeps everything a restore writes and nothing it cannot', () => {
    const document = fixture()
    const restorable = portableRestorableContent(document.content)
    expect(restorable.artifacts).toEqual([])
    expect(restorable.messages.map((message) => message.artifactIds)).toEqual([[], [], []])
    expect(restorable.contentRefs[0]!.bodyAvailabilityAtExport).toBe('missing')
    expect({ ...restorable, artifacts: document.content.artifacts }).not.toEqual(document.content)
    expect(upgradePortableWorkspaceContent(document)).toBe(document.content)
  })

  test('the version-2 ledger names no retired product and no closed storage issue', () => {
    const text = canonicalPortableJson(PORTABLE_WORKSPACE_EXPORT_EXCLUSIONS)
    expect(text).not.toContain('Agent HQ')
    expect(text).not.toContain('#86')
    expect(text).not.toContain('#193')
    const artifacts = PORTABLE_WORKSPACE_EXPORT_EXCLUSIONS.find(
      (entry) => entry.class === 'artifact_bytes_and_locations'
    )
    expect(artifacts?.treatment).toBe('metadata_only')
  })

  test('accepts a closed version-2 document covering every family', () => {
    const result = validatePortableWorkspaceExport(fixture())
    expect(result.ok).toBe(true)
  })

  test("carries a task's follow-ups without the turn that ran one, and does without them", () => {
    const document = fixture()
    const [task] = document.content.tasks
    const followUp = {
      author: 'person',
      createdAt: at,
      dueAt: at,
      firedAt: at,
      id: taskId,
      state: 'fired',
      title: 'Look at the first backup',
    }
    const holding = (followUps: unknown) => ({
      ...document,
      content: { ...document.content, tasks: [{ ...task, followUps }] },
    })
    expect(validatePortableWorkspaceExport(document).ok).toBe(true)
    expect(validatePortableWorkspaceExport(holding([followUp])).ok).toBe(true)
    const scheduled = { ...followUp, scheduledByUserId: memberId }
    expect(validatePortableWorkspaceExport(holding([scheduled])).ok).toBe(true)
    for (const defective of [
      [{ ...followUp, intentId: 'turn-1' }],
      // Someone the document does not list.
      [{ ...followUp, scheduledByUserId: taskId }],
      [{ ...followUp, title: undefined }],
      [{ ...followUp, title: 'x'.repeat(201) }],
      Array.from({ length: 21 }, () => followUp),
      null,
    ])
      expect(validatePortableWorkspaceExport(holding(defective)).ok).toBe(false)
  })

  test('keeps conversation order explicit: messages are listed by channel and numbered from 1 within it', () => {
    const base = fixture()
    const [root, reply, ...rest] = base.content.messages
    const swapped = {
      ...base,
      content: { ...base.content, messages: [reply!, root!, ...rest] },
    }
    const swappedPaths = issuesOf(swapped).map((issue) => issue.path)
    expect(swappedPaths).toContain('content.messages[0].channelOrder')
    expect(swappedPaths).toContain('content.messages[1].channelOrder')

    const gapped = clone(fixture())
    gapped.content.messages[1]!.channelOrder = 3
    expect(issuesOf(gapped).map((issue) => issue.path)).toContain(
      'content.messages[1].channelOrder'
    )
  })

  test('every external domain class is named by the version-2 ledger, so an import can report each one', () => {
    const ledger = PORTABLE_WORKSPACE_EXPORT_EXCLUSIONS.map((exclusion) => exclusion.class)
    for (const cls of PORTABLE_EXTERNAL_DOMAIN_CLASSES) expect(ledger).toContain(cls)
  })

  test('rejects values that are not documents without throwing', () => {
    for (const value of [null, undefined, 42, 'export', [], { format: 'other' }]) {
      expect(validatePortableWorkspaceExport(value).ok).toBe(false)
    }
  })

  test('rejects an unknown format or format version', () => {
    const wrongFormat = { ...fixture(), format: 'adea.other' }
    const wrongVersion = { ...fixture(), formatVersion: 3 }
    expect(issuesOf(wrongFormat).map((issue) => issue.path)).toContain('document.format')
    expect(issuesOf(wrongVersion).map((issue) => issue.path)).toContain('document.formatVersion')
  })

  test('rejects any unknown field at every level, so new columns cannot leak by default', () => {
    const topLevel = { ...clone(fixture()), privateNotes: 'x' }
    const nested = clone(fixture())
    ;(nested.content.messages[0] as Record<string, unknown>).nativeSessionRef = 'native'
    const credential = clone(fixture())
    ;(credential.content.users[0] as Record<string, unknown>).email = 'owner@example.test'
    const withheldBody = clone(fixture())
    ;(withheldBody.content.contentRefs[0] as Record<string, unknown>).ciphertext = 'opaque'

    expect(issuesOf(topLevel)).toContainEqual(
      expect.objectContaining({ code: 'unknown_field', path: 'document.privateNotes' })
    )
    expect(issuesOf(nested)).toContainEqual(
      expect.objectContaining({
        code: 'unknown_field',
        path: 'document.content.messages[0].nativeSessionRef',
      })
    )
    expect(issuesOf(credential)).toContainEqual(
      expect.objectContaining({ code: 'unknown_field', path: 'document.content.users[0].email' })
    )
    expect(issuesOf(withheldBody)).toContainEqual(
      expect.objectContaining({
        code: 'unknown_field',
        path: 'document.content.contentRefs[0].ciphertext',
      })
    )
  })

  test('rejects prototype-named unknown fields parsed from JSON', () => {
    const withProto = JSON.parse(JSON.stringify(fixture())) as PortableWorkspaceExport
    const protoField = JSON.parse('{"__proto__":{"hidden":"not part of v1"}}')
    Object.defineProperty(
      withProto.content.workspace,
      '__proto__',
      Object.getOwnPropertyDescriptor(protoField, '__proto__')!
    )

    const withConstructor = clone(fixture())
    const constructorField = JSON.parse('{"constructor":{"hidden":"not part of v1"}}')
    Object.defineProperty(
      withConstructor.content.workspace,
      'constructor',
      Object.getOwnPropertyDescriptor(constructorField, 'constructor')!
    )

    expect(issuesOf(withProto)).toContainEqual(
      expect.objectContaining({
        code: 'unknown_field',
        path: 'document.content.workspace.__proto__',
      })
    )
    expect(issuesOf(withConstructor)).toContainEqual(
      expect.objectContaining({
        code: 'unknown_field',
        path: 'document.content.workspace.constructor',
      })
    )
  })

  test('rejects inherited names as variant tags', () => {
    for (const tag of ['toString', 'constructor', '__proto__', 'hasOwnProperty']) {
      const document = clone(fixture())
      const body = document.content.messages[0]!.body as unknown as Record<string, unknown>
      body.kind = tag
      delete body.text

      expect(issuesOf(document)).toContainEqual(
        expect.objectContaining({
          code: 'value',
          path: 'document.content.messages[0].body.kind',
        })
      )
    }
  })

  test('refuses a content ref that claims a body, availability or any storage other than local authority', () => {
    const availability = clone(fixture())
    ;(availability.content.contentRefs[0] as Record<string, unknown>).availability = 'available'
    const cloudStorage = clone(fixture())
    ;(cloudStorage.content.contentRefs[0] as { storagePolicy: string }).storagePolicy = 'cloud'

    expect(issuesOf(availability).map((issue) => issue.code)).toContain('unknown_field')
    expect(issuesOf(cloudStorage).map((issue) => issue.code)).toContain('value')
  })

  test('requires the version-1 exclusion ledger verbatim', () => {
    const trimmed = clone(fixture())
    trimmed.exclusions = trimmed.exclusions.filter((entry) => entry.class !== 'credentials')
    expect(issuesOf(trimmed)).toContainEqual(
      expect.objectContaining({ code: 'exclusions', path: 'document.exclusions' })
    )
  })

  test('rejects non-canonical identifiers, timestamps and digests', () => {
    const upperId = clone(fixture())
    upperId.content.users[0]!.userId = 'ABCDEF01-0000-4000-8000-000000000001'
    const looseTime = clone(fixture())
    ;(looseTime.content.tasks[0] as { createdAt: string }).createdAt = '2026-10-01T10:00:00Z'
    const shortDigest = clone(fixture())
    ;(shortDigest as { contentDigest: { value: string } }).contentDigest.value = 'abc'

    expect(issuesOf(upperId)).toContainEqual(
      expect.objectContaining({ code: 'value', path: 'document.content.users[0].userId' })
    )
    expect(issuesOf(looseTime)).toContainEqual(
      expect.objectContaining({ code: 'value', path: 'document.content.tasks[0].createdAt' })
    )
    expect(issuesOf(shortDigest)).toContainEqual(
      expect.objectContaining({ code: 'value', path: 'document.contentDigest.value' })
    )
  })

  test('never echoes a bundle value in an issue', () => {
    const canary = 'CANARY-SECRET-7f3a9c'
    const hostile = clone(fixture())
    ;(hostile.content.users[0] as { userId: string }).userId = canary
    const serialized = JSON.stringify(issuesOf(hostile))
    expect(serialized).not.toContain(canary)
  })

  test('fails closed on a message that names a channel, user or agent outside the document', () => {
    const danglingChannel = clone(fixture())
    danglingChannel.content.messages[0]!.channelId = id(90)
    const danglingAuthor = clone(fixture())
    danglingAuthor.content.messages[0]!.sender = { kind: 'user', userId: id(91) }
    const danglingMention = clone(fixture())
    danglingMention.content.messages[0]!.mentions = [{ agentId: id(92), kind: 'agent' }]

    for (const bundle of [danglingChannel, danglingAuthor, danglingMention]) {
      expect(issuesOf(bundle).some((issue) => issue.code === 'closure')).toBe(true)
    }
  })

  test('refuses thread and reply links across channels', () => {
    const crossChannel = clone(fixture())
    crossChannel.content.messages[1]!.channelId = privateChannelId
    expect(issuesOf(crossChannel).some((issue) => issue.code === 'invariant')).toBe(true)
  })

  test('keeps deletion and body in agreement', () => {
    const deletedWithBody = clone(fixture())
    deletedWithBody.content.messages[0]!.deletedAt = later
    const bodyOnDeleted = clone(fixture())
    bodyOnDeleted.content.messages[2]!.deletedAt = null
    expect(issuesOf(deletedWithBody).some((issue) => issue.code === 'invariant')).toBe(true)
    expect(issuesOf(bodyOnDeleted).some((issue) => issue.code === 'invariant')).toBe(true)
  })

  test('refuses a plaintext body, which a portable document never carries', () => {
    const plaintext = clone(fixture())
    ;(plaintext.content.messages[0] as Record<string, unknown>).body = {
      kind: 'text',
      text: 'Plan the export.',
    }
    expect(issuesOf(plaintext)).toContainEqual(
      expect.objectContaining({ path: 'document.content.messages[0].body.kind' })
    )
  })

  test('carries a sealed body as its ciphertext and binding, and refuses a malformed seal', () => {
    const sealed = clone(fixture())
    const seal = {
      workspaceId: 'cp-workspace',
      messageId: sealed.content.messages[0]!.messageId,
      field: 'body',
      ckv: 1,
      nonce: 'AAAAAAAAAAAAAAAA',
      ciphertext: 'c2VhbGVk',
    }
    sealed.content.messages[0]!.body = { kind: 'sealed', sealed: seal as never }
    expect(validatePortableWorkspaceExport(sealed).ok).toBe(true)
    for (const changed of [{ nonce: 'short' }, { field: 'other' }, { ckv: 0 }, { extra: 'x' }]) {
      const malformed = clone(sealed)
      malformed.content.messages[0]!.body = {
        kind: 'sealed',
        sealed: { ...seal, ...changed } as never,
      }
      expect(validatePortableWorkspaceExport(malformed).ok).toBe(false)
    }
  })

  test('refuses a seal bound to another message, another workspace, or the wrong sender', () => {
    const base = clone(fixture())
    const [first, second] = base.content.messages
    const sealedWith = (firstSeal: object, secondSeal = boundSeal(second!.messageId)) => {
      const bundle = clone(base)
      bundle.content.messages[0]!.body = { kind: 'sealed', sealed: firstSeal as never }
      bundle.content.messages[1]!.body = { kind: 'sealed', sealed: secondSeal as never }
      return validatePortableWorkspaceExport(bundle).ok
    }
    expect(first!.sender.kind).toBe('user')
    expect(sealedWith(boundSeal(first!.messageId))).toBe(true)
    expect(sealedWith(boundSeal(second!.messageId))).toBe(false)
    expect(sealedWith(boundSeal(first!.messageId, 'body', 'cp-elsewhere'))).toBe(false)
    expect(sealedWith(boundSeal(second!.messageId, 'answer'))).toBe(false)
  })

  test("carries a child's recorded status, and refuses one that is not a child status", () => {
    const status = clone(fixture())
    const recorded = { kind: 'lead_child', role: 'researcher', state: 'cancelled' }
    status.content.messages[0]!.body = { kind: 'status', status: recorded as never }
    expect(validatePortableWorkspaceExport(status).ok).toBe(true)
    for (const changed of [{ kind: 'other' }, { state: 'running' }, { role: '' }, { extra: 'x' }]) {
      const malformed = clone(status)
      malformed.content.messages[0]!.body = {
        kind: 'status',
        status: { ...recorded, ...changed } as never,
      }
      expect(validatePortableWorkspaceExport(malformed).ok).toBe(false)
    }
  })

  test('requires exactly one task objective source and a standalone workspace lead', () => {
    const bothObjectives = clone(fixture())
    bothObjectives.content.tasks[0]!.objectiveContentRefId = contentRefId
    const leadInProject = clone(fixture())
    leadInProject.content.agents[0]!.isWorkspaceLead = true
    expect(issuesOf(bothObjectives).some((issue) => issue.code === 'invariant')).toBe(true)
    expect(issuesOf(leadInProject).some((issue) => issue.code === 'invariant')).toBe(true)
  })

  test('a group may be filed in a project but never binds an Agent', () => {
    const groupInProject = clone(fixture())
    groupInProject.content.channels[1]!.projectId = projectId
    const groupWithAgent = clone(fixture())
    groupWithAgent.content.channels[1]!.agentId = agentId
    expect(validatePortableWorkspaceExport(groupInProject).ok).toBe(true)
    expect(issuesOf(groupWithAgent).some((issue) => issue.code === 'invariant')).toBe(true)
  })

  test('rejects duplicated records and self-dependent tasks', () => {
    const duplicateUser = clone(fixture())
    duplicateUser.content.users.push({ displayName: 'Again', userId: ownerId })
    const selfDependency = clone(fixture())
    selfDependency.content.taskDependencies = [{ dependsOnTaskId: taskId, taskId }]
    expect(issuesOf(duplicateUser).some((issue) => issue.code === 'duplicate')).toBe(true)
    expect(issuesOf(selfDependency).some((issue) => issue.code === 'invariant')).toBe(true)
  })

  test('bounds every family so an oversized bundle is refused rather than parsed', () => {
    const oversized = clone(fixture())
    oversized.content.users = Array.from(
      { length: PORTABLE_WORKSPACE_EXPORT_MAX_RECORDS + 1 },
      (_, index) => ({
        displayName: null,
        userId: id(index + 1000),
      })
    )
    expect(issuesOf(oversized).some((issue) => issue.code === 'limit')).toBe(true)
  })

  test('stops at a bounded number of issues, so a malformed bundle cannot fill memory with them', () => {
    // One record with thousands of unknown keys: before the bound, each key was its own issue, and
    // an 8 MiB bundle of short keys reported about 937,000 of them (+110 MB heap, 1.4 s).
    const noisy = clone(fixture()) as unknown as { content: { users: Record<string, unknown>[] } }
    for (let index = 0; index < 5_000; index += 1) noisy.content.users[0]![`k${index}`] = 0
    const issues = issuesOf(noisy)
    expect(issues).toHaveLength(PORTABLE_WORKSPACE_EXPORT_MAX_ISSUES)
    expect(issues[0]).toMatchObject({
      code: 'unknown_field',
      path: 'document.content.users[0].k0',
    })
    // A bundle with a handful of issues still reports every one of them.
    const few = clone(fixture()) as unknown as { content: { users: Record<string, unknown>[] } }
    few.content.users[0]!.extra = true
    expect(issuesOf(few).map((issue) => issue.path)).toEqual(['document.content.users[0].extra'])
  })
})

function reverseKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(reverseKeys)
  if (typeof value !== 'object' || value === null) return value
  const reversed: Record<string, unknown> = {}
  for (const key of Object.keys(value).toReversed())
    reversed[key] = reverseKeys((value as Record<string, unknown>)[key])
  return reversed
}

describe('canonical portable JSON', () => {
  test('sorts object keys at every depth and preserves array order', () => {
    expect(canonicalPortableJson({ b: 1, a: { d: [{ z: 1, y: 2 }], c: 'x' } })).toBe(
      '{"a":{"c":"x","d":[{"y":2,"z":1}]},"b":1}'
    )
  })

  test('is independent of the order a document was serialized in', () => {
    const original = fixture()
    expect(JSON.stringify(reverseKeys(original))).not.toBe(JSON.stringify(original))
    expect(canonicalPortableJson(reverseKeys(original))).toBe(canonicalPortableJson(original))
  })

  test('preserves own __proto__ keys while sorting JSON-parsed objects', () => {
    const value = JSON.parse('{"__proto__":{"z":1,"a":2}}')
    expect(canonicalPortableJson(value)).toBe('{"__proto__":{"a":2,"z":1}}')
  })
})

describe('portable JSON UTF-8 byte length', () => {
  test('matches compact JSON bytes for escapes, Unicode and nested values', () => {
    const value = {
      'quote"key': ['line\nbreak', 'é', '😀', '\ud800', '\u2028', null, true, -12.5],
      nested: { escaped: '\t\\' },
    }
    expect(portableJsonUtf8ByteLength(value)).toBe(
      new TextEncoder().encode(JSON.stringify(value)).byteLength
    )
  })

  test('counts non-finite numbers as JSON null', () => {
    expect(portableJsonUtf8ByteLength({ values: [Number.NaN, Number.POSITIVE_INFINITY] })).toBe(
      new TextEncoder().encode(JSON.stringify({ values: [null, null] })).byteLength
    )
  })
})
