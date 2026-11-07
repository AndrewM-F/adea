import { describe, expect, test } from 'bun:test'

import {
  PORTABLE_WORKSPACE_EXPORT_EXCLUSIONS,
  PORTABLE_WORKSPACE_EXPORT_FORMAT,
  PORTABLE_WORKSPACE_EXPORT_V1_EXCLUSIONS,
  type PortableWorkspaceExport,
  type PortableWorkspaceExportContent,
} from '@adea-ai/types/portable-export'

import { portableContentDigest } from '../../src/portable-export-content'
import { checkPortableBundle, PortableImportError } from '../../src/portable-import-guards'

const workspaceId = '00000000-0000-4000-8000-0000000000aa'
const ownerId = '00000000-0000-4000-8000-0000000000bb'
const at = '2026-10-01T10:00:00.000Z'

/** The smallest document the contract accepts: one workspace and nothing else. */
function minimalDocument(): PortableWorkspaceExport {
  const content: PortableWorkspaceExportContent = {
    agents: [],
    artifacts: [],
    channels: [],
    contentRefs: [],
    executionAttempts: [],
    messages: [],
    projects: [],
    taskDependencies: [],
    tasks: [],
    users: [],
    workspace: {
      accent: null,
      createdAt: at,
      logoKind: 'box',
      logoValue: null,
      name: 'Restored',
      scene: 'home',
      updatedAt: at,
      version: 1,
      workspaceId,
    },
  }
  return {
    content,
    contentDigest: { algorithm: 'sha256', value: portableContentDigest(content) },
    exclusions: PORTABLE_WORKSPACE_EXPORT_EXCLUSIONS,
    exportedAt: at,
    exportedBy: { role: 'owner', userId: ownerId },
    format: PORTABLE_WORKSPACE_EXPORT_FORMAT,
    formatVersion: 2,
  }
}

/** The same workspace written by a version-1 exporter: no artifact family, the version-1 ledger. */
function minimalV1Document() {
  const { artifacts: _artifacts, ...content } = minimalDocument().content
  return {
    content,
    contentDigest: { algorithm: 'sha256', value: portableContentDigest(content) },
    exclusions: PORTABLE_WORKSPACE_EXPORT_V1_EXCLUSIONS,
    exportedAt: at,
    exportedBy: { role: 'owner', userId: ownerId },
    format: PORTABLE_WORKSPACE_EXPORT_FORMAT,
    formatVersion: 1,
  }
}

function refusalOf(bundle: unknown): PortableImportError {
  try {
    checkPortableBundle(bundle)
  } catch (error) {
    return error as PortableImportError
  }
  throw new Error('expected the bundle to be refused')
}

describe('portable import guards', () => {
  test('a version-2 document with a matching digest passes unchanged', () => {
    const document = minimalDocument()
    expect(checkPortableBundle(document)).toEqual(document)
  })

  test('a version-1 document with its own ledger and digest still passes', () => {
    const document = minimalV1Document()
    expect(checkPortableBundle(document)).toEqual(document)
  })

  test('a version-1 document cannot borrow the version-2 ledger, nor version 2 the version-1 one', () => {
    const v1 = { ...minimalV1Document(), exclusions: PORTABLE_WORKSPACE_EXPORT_EXCLUSIONS }
    expect(refusalOf(v1).issues.map((issue) => issue.path)).toContain('document.exclusions')
    const v2 = { ...minimalDocument(), exclusions: PORTABLE_WORKSPACE_EXPORT_V1_EXCLUSIONS }
    expect(refusalOf(v2).issues.map((issue) => issue.path)).toContain('document.exclusions')
    const v1WithArtifacts = minimalV1Document() as Record<string, unknown> & {
      content: Record<string, unknown>
    }
    v1WithArtifacts.content.artifacts = []
    expect(refusalOf(v1WithArtifacts).issues.map((issue) => issue.path)).toContain(
      'document.content.artifacts'
    )
  })

  test('refuses a bundle that fails the contract, with issue paths and no bundle values', () => {
    const document = { ...minimalDocument(), format: 'adea.other' }
    const error = refusalOf(document)
    expect(error).toBeInstanceOf(PortableImportError)
    expect(error.code).toBe('invalid_document')
    expect(error.issues.map((issue) => issue.path)).toContain('document.format')
    expect(JSON.stringify(error.issues)).not.toContain('adea.other')
  })

  test('refuses content that does not hash to its digest', () => {
    const document = minimalDocument()
    const tampered = {
      ...document,
      content: {
        ...document.content,
        workspace: { ...document.content.workspace, name: 'Edited' },
      },
    }
    expect(refusalOf(tampered).code).toBe('digest_mismatch')
  })

  test('rejects a constructor field even with a digest over that field', () => {
    const document = minimalDocument()
    const constructorField = JSON.parse('{"constructor":{"hidden":"not part of v1"}}')
    Object.defineProperty(
      document.content.workspace,
      'constructor',
      Object.getOwnPropertyDescriptor(constructorField, 'constructor')!
    )
    document.contentDigest.value = portableContentDigest(document.content)

    const error = refusalOf(document)
    expect(error.code).toBe('invalid_document')
    expect(error.issues).toContainEqual(
      expect.objectContaining({
        code: 'unknown_field',
        path: 'document.content.workspace.constructor',
      })
    )
  })

  test('refuses a bundle that carries execution attempts, which are runtime state', () => {
    const document = minimalDocument()
    const taskId = '00000000-0000-4000-8000-0000000000cc'
    const content: PortableWorkspaceExportContent = {
      ...document.content,
      executionAttempts: [
        { attempt: 1, change: 'initial', createdAt: at, locationKind: 'local_device', taskId },
      ],
      tasks: [
        {
          agentId: null,
          channelId: null,
          createdAt: at,
          creatorUserId: ownerId,
          kind: 'chore',
          lifecycleState: 'completed',
          messageId: null,
          objective: 'Run it in the cloud.',
          objectiveContentRefId: null,
          priority: 'normal',
          projectId: null,
          taskId,
          threadRootMessageId: null,
          title: 'Ran in the cloud',
          updatedAt: at,
          version: 1,
        },
      ],
      users: [{ displayName: 'Owner', userId: ownerId }],
    }
    const error = refusalOf({
      ...document,
      content,
      contentDigest: { algorithm: 'sha256', value: portableContentDigest(content) },
    })
    expect(error.code).toBe('invalid_document')
    expect(error.issues.map((issue) => issue.path)).toEqual(['document.content.executionAttempts'])
  })

  test('refuses a non-object bundle as an invalid document', () => {
    expect(refusalOf('not a bundle').code).toBe('invalid_document')
    expect(refusalOf(null).code).toBe('invalid_document')
  })
})
