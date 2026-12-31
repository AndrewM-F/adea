import { describe, expect, test } from 'bun:test'

import {
  PORTABLE_WORKSPACE_EXPORT_MAX_BYTES,
  PORTABLE_WORKSPACE_EXPORT_MAX_RECORDS,
  validatePortableWorkspaceExport,
} from '@adea-ai/types/portable-export'

import {
  bounded,
  buildPortableWorkspaceExport,
  byKey,
  groupBy,
  mapPortableContent,
  PORTABLE_SYSTEM_SENDER_ID,
  PortableExportError,
  portableContentDigest,
  type ReadInputs,
} from '../../src/portable-export-content'
import { sealedBody } from '../fixtures/sealed-body'

/** A body sealed for its own message, with a ciphertext large enough to fill the export budget. */
const large = (id: string) => ({
  ...sealedBody('', 'body', id).bodySealed,
  ciphertext: 'x'.repeat(100_000),
})

const ids = {
  agent: '00000000-0000-4000-8000-00000000a001',
  channel: '00000000-0000-4000-8000-00000000c001',
  channelHidden: '00000000-0000-4000-8000-00000000c002',
  contentRef: '00000000-0000-4000-8000-00000000d001',
  contentRefHidden: '00000000-0000-4000-8000-00000000d002',
  message: '00000000-0000-4000-8000-00000000e001',
  messageReply: '00000000-0000-4000-8000-00000000e002',
  messageDeleted: '00000000-0000-4000-8000-00000000e003',
  messageHiddenRef: '00000000-0000-4000-8000-00000000e004',
  messageOtherChannel: '00000000-0000-4000-8000-00000000e005',
  project: '00000000-0000-4000-8000-00000000f001',
  projectHidden: '00000000-0000-4000-8000-00000000f002',
  task: '00000000-0000-4000-8000-00000000b001',
  taskHidden: '00000000-0000-4000-8000-00000000b002',
  user: '00000000-0000-4000-8000-000000001001',
  taskMissing: '00000000-0000-4000-8000-00000000b003',
  workspace: '00000000-0000-4000-8000-0000000000aa',
}
const at = new Date('2026-10-01T10:00:00.000Z')
const artifactId = (n: number) => `00000000-0000-4000-8000-00000000a${String(n).padStart(3, '0')}`
const iso = '2026-10-01T10:00:00.000Z'
const binding = 'runtime-binding:v1:ENCODED-PRIVATE-BINDING-7f3a'

/** Plain fixtures for the reader's output. The mapper reads only the fields listed here. */
function inputs(overrides: Partial<ReadInputs> = {}): ReadInputs {
  const message = (fields: Record<string, unknown>) => ({
    artifactIds: [],
    channelId: ids.channel,
    createdAt: iso,
    deleted: false,
    id: ids.message,
    mentions: [],
    sender: { kind: 'user', userId: ids.user },
    sequence: 1,
    updatedAt: iso,
    version: 1,
    workspaceId: ids.workspace,
    ...fields,
  })
  const base = {
    agentRows: [],
    artifactRows: [],
    channels: [
      {
        createdAt: iso,
        id: ids.channel,
        isPrimaryProjectChannel: false,
        kind: 'group',
        lifecycleState: 'active',
        participants: [{ kind: 'user', userId: ids.user }],
        sortOrder: 0,
        title: 'Lane',
        updatedAt: iso,
        version: 1,
        visibility: 'workspace',
        workspaceId: ids.workspace,
      },
    ],
    contentRefRows: [],
    dependencyRows: [],
    memberRows: [],
    messages: [
      message({
        bodySealed: sealedBody('Plain text', 'body', ids.message).bodySealed,
        id: ids.message,
        sequence: 1,
      }),
      message({
        deleted: true,
        deletedAt: iso,
        id: ids.messageDeleted,
        sequence: 2,
      }),
      message({
        id: ids.messageReply,
        replyToMessageId: ids.message,
        sender: { kind: 'system', systemId: binding },
        sequence: 3,
        threadRootMessageId: ids.message,
        bodySealed: sealedBody('System reply body', 'body', ids.messageReply).bodySealed,
      }),
      message({
        bodyContentRefId: ids.contentRefHidden,
        id: ids.messageHiddenRef,
        sequence: 4,
      }),
      message({
        channelId: ids.channelHidden,
        id: ids.messageOtherChannel,
        sequence: 5,
        threadRootMessageId: ids.message,
        bodySealed: sealedBody('Cross-channel reply', 'body', ids.messageOtherChannel).bodySealed,
      }),
    ],
    projectRows: [
      {
        createdAt: at,
        iconKey: 'folder',
        id: ids.project,
        lifecycleState: 'active',
        name: 'Lane project',
        sortOrder: 0,
        sourceKind: 'none',
        updatedAt: at,
        visibility: 'members',
      },
    ],
    taskRows: [
      {
        agentId: ids.agent,
        channelId: ids.channel,
        createdAt: at,
        creatorUserId: ids.user,
        followUps: [],
        id: ids.task,
        kind: 'feature',
        lifecycleState: 'queued',
        messageId: ids.message,
        objective: 'Plan the lane.',
        objectiveContentRefId: null,
        priority: 'normal',
        projectId: ids.project,
        threadRootMessageId: null,
        title: 'Lane task',
        updatedAt: at,
        version: 1,
      },
      {
        agentId: null,
        channelId: ids.channelHidden,
        createdAt: at,
        creatorUserId: ids.user,
        followUps: [],
        id: ids.taskHidden,
        kind: 'bug',
        lifecycleState: 'created',
        messageId: ids.messageOtherChannel,
        objective: 'Outside the audience.',
        objectiveContentRefId: null,
        priority: 'low',
        projectId: ids.project,
        threadRootMessageId: null,
        title: 'Outside task',
        updatedAt: at,
        version: 1,
      },
    ],
    userRows: [{ displayName: 'Lane user', id: ids.user }],
    visibleContentRefIds: new Set<string>(),
    workspace: {
      accent: null,
      createdAt: at,
      id: ids.workspace,
      logoKind: 'box',
      logoValue: null,
      name: 'Lane workspace',
      scene: 'home',
      updatedAt: at,
      version: 1,
    },
    ...overrides,
  }
  return base as unknown as ReadInputs
}

describe('portable export mapping', () => {
  test('a system sender leaves as the opaque label, never as the stored identifier', () => {
    const content = mapPortableContent(inputs())
    const serialized = JSON.stringify(content)
    expect(serialized).not.toContain(binding)
    expect(serialized).not.toContain('ENCODED-PRIVATE-BINDING')
    const reply = content.messages.find((message) => message.messageId === ids.messageReply)
    expect(reply?.sender).toEqual({ kind: 'system', systemId: PORTABLE_SYSTEM_SENDER_ID })
  })

  test('a deleted message becomes a tombstone with no body, and a withheld body takes its message and links with it', () => {
    const content = mapPortableContent(inputs())
    const deleted = content.messages.find((message) => message.messageId === ids.messageDeleted)
    expect(deleted?.body).toEqual({ kind: 'deleted' })
    expect(deleted?.deletedAt).toBe(iso)
    expect(content.messages.map((message) => message.messageId)).not.toContain(ids.messageHiddenRef)
  })

  test('a sealed body travels as its ciphertext and binding, unchanged, with its links kept', () => {
    const sealedId = '00000000-0000-4000-8000-00000000e006'
    const sealed = {
      ciphertext: 'U0VBTEVELVVOSVQtQ0lQSEVSVEVYVA',
      ckv: 1,
      field: 'prompt',
      messageId: sealedId,
      nonce: 'AAAAAAAAAAAAAAAA',
      // Every seal in one export names the same workspace, as the fixture seals do.
      workspaceId: 'cp-workspace',
    } as const
    const base = inputs()
    const withSealed = inputs({
      messages: [
        ...base.messages.map((message) =>
          message.id === ids.messageReply
            ? { ...message, replyToMessageId: sealedId, threadRootMessageId: sealedId }
            : message
        ),
        {
          ...base.messages[0]!,
          bodySealed: sealed,
          bodyText: undefined,
          id: sealedId,
          sequence: 0,
        },
      ],
    })
    const content = mapPortableContent(withSealed)
    const exported = content.messages.find((message) => message.messageId === sealedId)
    expect(exported?.body).toEqual({ kind: 'sealed', sealed })
    const reply = content.messages.find((message) => message.messageId === ids.messageReply)
    expect(reply?.replyToMessageId).toBe(sealedId)
    expect(reply?.threadRootMessageId).toBe(sealedId)
    expect(
      content.messages.every((message) => message.body.kind !== 'text' || message.body.text !== '')
    ).toBe(true)
    expect(
      validatePortableWorkspaceExport(
        buildPortableWorkspaceExport(content, {
          exportedAt: at,
          exportedBy: { role: 'owner', userId: ids.user },
        })
      ).ok
    ).toBe(true)
  })

  test('a same-channel thread or reply link is kept, and a message in a channel that is not exported is withheld', () => {
    const content = mapPortableContent(inputs())
    const reply = content.messages.find((message) => message.messageId === ids.messageReply)
    expect(reply?.threadRootMessageId).toBe(ids.message)
    expect(reply?.replyToMessageId).toBe(ids.message)
    expect(content.messages.map((message) => message.messageId)).not.toContain(
      ids.messageOtherChannel
    )
  })

  test('conversation order follows the source sequence, not the identifier, whatever order the input lists', () => {
    // The root has the greater identifier and the lower sequence, so an order by identifier inverts the thread.
    const base = {
      artifactIds: [],
      channelId: ids.channel,
      createdAt: iso,
      deleted: false,
      mentions: [],
      sender: { kind: 'user', userId: ids.user },
      updatedAt: iso,
      version: 1,
      workspaceId: ids.workspace,
    }
    const root = {
      ...base,
      bodySealed: sealedBody('Root', 'body', ids.messageReply).bodySealed,
      id: ids.messageReply,
      sequence: 1,
    }
    const reply = {
      ...base,
      bodySealed: sealedBody('Reply', 'body', ids.message).bodySealed,
      id: ids.message,
      replyToMessageId: ids.messageReply,
      sequence: 2,
      threadRootMessageId: ids.messageReply,
    }
    const content = mapPortableContent(
      inputs({ messages: [reply, root] as unknown as ReadInputs['messages'] })
    )
    expect(content.messages.map((message) => message.messageId)).toEqual([
      ids.messageReply,
      ids.message,
    ])
    expect(content.messages.map((message) => message.channelOrder)).toEqual([1, 2])
    expect(content.messages[1]?.replyToMessageId).toBe(ids.messageReply)
    expect(content.messages[1]?.threadRootMessageId).toBe(ids.messageReply)
  })

  test('a link to a task or channel that is not exported is cleared to null', () => {
    const content = mapPortableContent(
      inputs({
        channels: [
          {
            ...(inputs().channels[0] as object),
            taskId: ids.taskMissing,
          } as unknown as ReadInputs['channels'][number],
        ],
      })
    )
    expect(content.channels[0]?.taskId).toBeNull()
    const task = content.tasks.find((row) => row.taskId === ids.task)
    expect(task?.channelId).toBe(ids.channel)
    const hidden = content.tasks.find((row) => row.taskId === ids.taskHidden)
    expect(hidden?.messageId).toBeNull()
    expect(hidden?.channelId).toBeNull()
  })

  test('only dependencies whose both ends are exported survive', () => {
    const content = mapPortableContent(
      inputs({
        dependencyRows: [
          { dependsOnTaskId: ids.taskHidden, taskId: ids.task },
          { dependsOnTaskId: ids.taskMissing, taskId: ids.task },
        ] as unknown as ReadInputs['dependencyRows'],
      })
    )
    expect(content.taskDependencies).toEqual([
      { dependsOnTaskId: ids.taskHidden, taskId: ids.task },
    ])
  })

  test('a content ref is metadata only; availability deleted becomes a deleted body state', () => {
    const content = mapPortableContent(
      inputs({
        contentRefRows: [
          {
            availability: 'deleted',
            contentType: 'message_body',
            createdAt: at,
            digestSha256: 'a'.repeat(64),
            id: ids.contentRef,
            keyVersion: 1,
            messageId: ids.message,
            revision: 1,
            schemaVersion: 1,
            sensitivity: 'sensitive',
            storagePolicy: 'local_authority',
            synchronizationPolicy: 'local_only',
            taskId: null,
            updatedAt: at,
          },
        ] as unknown as ReadInputs['contentRefRows'],
        visibleContentRefIds: new Set([ids.contentRef]),
      })
    )
    expect(content.contentRefs).toEqual([
      expect.objectContaining({
        bodyState: 'deleted',
        contentRefId: ids.contentRef,
        messageId: ids.message,
      }),
    ])
    expect(Object.keys(content.contentRefs[0]!)).not.toContain('availability')
  })

  test('an offline body is stated as offline at export, and its body still never travels', () => {
    const content = mapPortableContent(
      inputs({
        contentRefRows: [
          {
            availability: 'offline',
            contentType: 'task_objective',
            createdAt: at,
            digestSha256: 'b'.repeat(64),
            id: ids.contentRef,
            keyVersion: 1,
            messageId: null,
            revision: 1,
            schemaVersion: 1,
            sensitivity: 'restricted',
            storagePolicy: 'local_authority',
            synchronizationPolicy: 'local_only',
            taskId: ids.task,
            updatedAt: at,
          },
        ] as unknown as ReadInputs['contentRefRows'],
        visibleContentRefIds: new Set([ids.contentRef]),
      })
    )
    expect(content.contentRefs).toEqual([
      expect.objectContaining({
        bodyAvailabilityAtExport: 'offline',
        bodyState: 'local_authority',
      }),
    ])
  })

  test('artifact metadata travels without its locator, and links follow what is exported', () => {
    const canaries = {
      executionRef: 'EXECUTION-REF-canary',
      externalHarnessId: 'HARNESS-ID-canary',
      locationRef: 'ARTIFACT-LOCATOR-canary',
      provenance: { path: 'PROVENANCE-canary' },
      runtimeNodeId: 'RUNTIME-NODE-canary',
      sourceArtifactRef: 'SOURCE-REF-canary',
    }
    const artifact = (n: number, fields: Record<string, unknown> = {}) => ({
      ...canaries,
      agentId: null,
      availability: 'available',
      checksumSha256: 'c'.repeat(64),
      createdAt: at,
      filename: `file-${n}.txt`,
      id: artifactId(n),
      locationType: 'object_store',
      mediaType: 'text/plain',
      retentionPolicy: 'standard',
      sensitivity: 'workspace',
      sizeBytes: n,
      taskId: null,
      updatedAt: at,
      version: 1,
      ...fields,
    })
    const base = inputs()
    const content = mapPortableContent(
      inputs({
        artifactRows: [
          artifact(3, { availability: 'pending', locationType: 'runtime_node', taskId: ids.task }),
          artifact(1),
          // The task of an unexported project: the artifact is not exported either.
          artifact(2, { taskId: ids.taskMissing }),
          // An agent no included record names: kept, with no agent link.
          artifact(4, { agentId: ids.agent }),
        ] as unknown as ReadInputs['artifactRows'],
        messages: base.messages.map((message) =>
          message.id === ids.message
            ? {
                ...message,
                artifactIds: [artifactId(3), artifactId(2), artifactId(1), artifactId(3)],
              }
            : message.id === ids.messageDeleted
              ? { ...message, artifactIds: [artifactId(1)] }
              : message
        ),
      })
    )
    expect(content.artifacts.map((row) => row.artifactId)).toEqual([
      artifactId(1),
      artifactId(3),
      artifactId(4),
    ])
    expect(content.artifacts[1]).toEqual(
      expect.objectContaining({
        availabilityAtExport: 'pending',
        locationKind: 'runtime_node',
        taskId: ids.task,
      })
    )
    expect(content.artifacts[2]!.agentId).toBeNull()
    const byId = new Map(content.messages.map((message) => [message.messageId, message]))
    expect(byId.get(ids.message)!.artifactIds).toEqual([artifactId(1), artifactId(3)])
    expect(byId.get(ids.messageDeleted)!.artifactIds).toEqual([])
    const serialized = JSON.stringify(content)
    for (const canary of [
      'LOCATOR',
      'PROVENANCE',
      'RUNTIME-NODE',
      'HARNESS-ID',
      'EXECUTION-REF',
      'SOURCE-REF',
    ])
      expect(serialized).not.toContain(`${canary}-canary`)
    const document = buildPortableWorkspaceExport(content, {
      exportedAt: at,
      exportedBy: { role: 'member', userId: ids.user },
    })
    expect(validatePortableWorkspaceExport(document).ok).toBe(true)
  })

  test('an agent in a project the requester cannot see keeps its identity with no project link', () => {
    const content = mapPortableContent(
      inputs({
        agentRows: [
          {
            createdAt: at,
            id: ids.agent,
            isWorkspaceLead: false,
            lifecycleState: 'active',
            name: 'Researcher',
            profileId: 'profile.research',
            profileRevision: 0,
            profileState: 'available',
            profileVersion: '1.0.0',
            projectId: ids.projectHidden,
            revision: 0,
            roleSummary: null,
            updatedAt: at,
          },
        ] as unknown as ReadInputs['agentRows'],
      })
    )
    expect(content.agents).toEqual([
      expect.objectContaining({ agentId: ids.agent, name: 'Researcher', projectId: null }),
    ])
  })

  test('project members travel as listed, and the workspace record carries no owner field', () => {
    const content = mapPortableContent(
      inputs({
        memberRows: [
          { projectId: ids.project, role: 'editor', userId: ids.user },
        ] as unknown as ReadInputs['memberRows'],
      })
    )
    expect(content.projects[0]?.members).toEqual([{ role: 'editor', userId: ids.user }])
    expect(content.workspace).not.toHaveProperty('ownerUserId')
  })

  test('the built document is a valid version-2 export whose digest covers its content', () => {
    const content = mapPortableContent(inputs())
    const document = buildPortableWorkspaceExport(content, {
      exportedAt: at,
      exportedBy: { role: 'member', userId: ids.user },
    })
    expect(validatePortableWorkspaceExport(document).ok).toBe(true)
    expect(document.contentDigest.value).toBe(portableContentDigest(content))
  })

  test('keeps a valid near-boundary export and refuses the next oversized accumulation', () => {
    const sourceMessage = inputs().messages[0]!
    const messages = Array.from({ length: 83 }, (_, index) => {
      const id = `00000000-0000-4000-8000-${(2000 + index).toString(16).padStart(12, '0')}`
      return { ...sourceMessage, bodySealed: large(id), id, sequence: index + 1 }
    })
    const envelope = { exportedAt: at, exportedBy: { role: 'member' as const, userId: ids.user } }
    const content = mapPortableContent(inputs({ messages }), envelope)
    const document = buildPortableWorkspaceExport(content, envelope)
    const bytes = new TextEncoder().encode(JSON.stringify(document)).byteLength
    expect(bytes).toBeLessThanOrEqual(PORTABLE_WORKSPACE_EXPORT_MAX_BYTES)
    expect(bytes).toBeGreaterThan(PORTABLE_WORKSPACE_EXPORT_MAX_BYTES - 100_000)

    expect(() =>
      mapPortableContent(
        inputs({
          messages: [
            ...messages,
            {
              ...sourceMessage,
              bodySealed: large('00000000-0000-4000-8000-000000000999'),
              id: '00000000-0000-4000-8000-000000000999',
              sequence: messages.length + 1,
            },
          ],
        }),
        envelope
      )
    ).toThrow(PortableExportError)
  })

  test('a document that fails its own contract is refused as an invalid build, not emitted', () => {
    const content = mapPortableContent(inputs())
    const broken = {
      ...content,
      messages: [{ ...content.messages[0]!, channelId: ids.channelHidden }],
    }
    expect(() =>
      buildPortableWorkspaceExport(broken, {
        exportedAt: at,
        exportedBy: { role: 'member', userId: ids.user },
      })
    ).toThrow(PortableExportError)
  })

  test('a message with no sealed body is refused rather than exported in plaintext', () => {
    const { bodySealed: _, ...unsealed } = inputs().messages[0]!
    expect(() =>
      mapPortableContent(inputs({ messages: [unsealed] as unknown as ReadInputs['messages'] }))
    ).toThrow(
      expect.objectContaining({
        code: 'invalid_content',
        message: 'a message carries no sealed body',
      })
    )
  })
})

describe('portable export helpers', () => {
  test('a family above the bound fails closed as too large instead of truncating', () => {
    const oversized = Array.from({ length: PORTABLE_WORKSPACE_EXPORT_MAX_RECORDS + 1 }, () => 0)
    expect(() => bounded(oversized, 'messages')).toThrow(PortableExportError)
    expect(bounded([1, 2], 'messages')).toEqual([1, 2])
  })

  test('byKey orders records by their key and groupBy keeps every row under its key in input order', () => {
    expect(byKey([{ k: 'b' }, { k: 'a' }], (row) => row.k)).toEqual([{ k: 'a' }, { k: 'b' }])
    const groups = groupBy(
      [
        { g: 'x', n: 1 },
        { g: 'y', n: 2 },
        { g: 'x', n: 3 },
      ],
      (row) => row.g
    )
    expect(groups.get('x')?.map((row) => row.n)).toEqual([1, 3])
    expect(groups.get('y')?.map((row) => row.n)).toEqual([2])
  })
})

const workspace = (fields: object) =>
  mapPortableContent(inputs({ workspace: { ...inputs().workspace, ...fields } } as never)).workspace

const task = () => inputs().taskRows[0]!

const message = () => inputs().messages[0]!

const channel = () => inputs().channels[0]!

const project = () => inputs().projectRows[0]!

const user = (id: string) => ({ displayName: id, id })

const second = (id: string) => id.replace(/.$/, '9')

describe('a workspace with more than one of everything', () => {
  test('exports the same document whatever order the rows came in', () => {
    const other = {
      channel: second(ids.channel),
      project: second(ids.project),
      user: second(ids.user),
    }
    const rows = {
      channels: [
        {
          ...channel(),
          participants: [
            { kind: 'user', userId: ids.user },
            { agentId: ids.agent, kind: 'agent' },
          ],
        },
        { ...channel(), id: other.channel },
      ],
      memberRows: [
        { projectId: ids.project, role: 'editor', userId: other.user },
        { projectId: ids.project, role: 'viewer', userId: ids.user },
      ],
      projectRows: [{ ...project(), id: other.project }, project()],
      userRows: [user(other.user), user(ids.user)],
    }
    const forward = mapPortableContent(inputs(rows as never))
    const backward = mapPortableContent(
      inputs(
        Object.fromEntries(
          Object.entries(rows).map(([name, list]) => [name, (list as unknown[]).toReversed()])
        ) as never
      )
    )
    expect(portableContentDigest(backward)).toBe(portableContentDigest(forward))
    expect(forward.projects.map((row) => row.projectId)).toEqual([ids.project, other.project])
    expect(forward.projects[0]?.members.map((row) => row.userId)).toEqual([ids.user, other.user])
    expect(forward.users.map((row) => row.userId)).toEqual([ids.user, other.user])
    expect(forward.channels[0]?.participants).toEqual([
      { agentId: ids.agent, kind: 'agent' },
      { kind: 'user', userId: ids.user },
    ])
  })

  test('an Agent’s message, a status and an exported body keep what they are', () => {
    const content = mapPortableContent(
      inputs({
        contentRefRows: [
          {
            availability: 'available',
            contentType: 'message_body',
            createdAt: at,
            digestSha256: 'a'.repeat(64),
            id: ids.contentRef,
            keyVersion: 1,
            messageId: ids.messageDeleted,
            revision: 1,
            schemaVersion: 1,
            sensitivity: 'sensitive',
            storagePolicy: 'local_authority',
            synchronizationPolicy: 'adea_e2ee_sync',
            taskId: null,
            updatedAt: at,
          },
        ],
        messages: [
          { ...message(), sender: { agentId: ids.agent, kind: 'agent' } },
          {
            ...message(),
            bodySealed: undefined,
            bodyStatus: { kind: 'lead_child', role: 'reviewer', state: 'completed' },
            id: ids.messageReply,
            sequence: 2,
          },
          {
            ...message(),
            bodyContentRefId: ids.contentRef,
            bodySealed: undefined,
            id: ids.messageDeleted,
            sequence: 3,
          },
        ],
        visibleContentRefIds: new Set([ids.contentRef]),
      } as never)
    )
    expect(content.messages.map(({ body, sender }) => [sender.kind, body.kind])).toEqual([
      ['agent', 'sealed'],
      ['user', 'status'],
      ['user', 'content_ref'],
    ])
    // Older readers know the synchronized policy by its first name.
    expect(content.contentRefs).toEqual([
      expect.objectContaining({
        contentRefId: ids.contentRef,
        synchronizationPolicy: 'agent_hq_e2ee_sync',
      }),
    ])
  })

  test('a task keeps its follow-ups and its thread', () => {
    const followUp = {
      author: { kind: 'user', userId: ids.user },
      createdAt: iso,
      dueAt: iso,
      id: ids.taskMissing,
      state: 'pending',
      title: 'Check the lane',
    }
    const content = mapPortableContent(
      inputs({
        taskRows: [
          {
            ...task(),
            followUps: [
              followUp,
              { ...followUp, firedAt: iso, scheduledByUserId: ids.user, state: 'fired' },
            ],
            threadRootMessageId: ids.message,
          },
        ],
      } as never)
    )
    expect(content.tasks[0]).toMatchObject({
      followUps: [followUp, { firedAt: iso, scheduledByUserId: ids.user, state: 'fired' }],
      threadRootMessageId: ids.message,
    })
    expect(content.tasks[0]).not.toHaveProperty('followUps.0.firedAt')
  })

  test('a theme accent travels; an own colour and an uploaded logo do not', () => {
    expect(workspace({ accent: 'violet' }).accent).toBe('violet')
    expect(workspace({ accent: '#12ab34' }).accent).toBeNull()
    expect(workspace({ logoKind: 'image', logoValue: 'data:image/png;base64,AA' })).toMatchObject({
      logoKind: 'box',
      logoValue: null,
    })
  })
})
