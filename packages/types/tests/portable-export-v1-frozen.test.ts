import { describe, expect, test } from 'bun:test'
import { createHash } from 'node:crypto'

import {
  canonicalPortableJson,
  PORTABLE_WORKSPACE_EXPORT_V1_EXCLUSIONS,
  upgradePortableWorkspaceContent,
  validatePortableWorkspaceExport,
} from '@adea-ai/types/portable-export'

import frozenDocument from './fixtures/portable-export-v1-document.frozen.json'
import frozenLedger from './fixtures/portable-export-v1-ledger.frozen.json'

// The version-1 exclusion ledger is part of the serialized export format: a
// document must carry it verbatim, so an export written by an older build has
// to keep validating and an older reader has to keep accepting new exports.
// These fixtures were captured from the module before any branding change and
// are deliberately NOT derived from the current constant, so editing the
// constant (including its wording, which still names the retired "Agent HQ"
// product) fails here instead of silently moving the format.
//
// The hash is the SHA-256 of canonicalPortableJson(frozen ledger). Changing the
// ledger is a format migration: add a new version rather than editing this.
const FROZEN_LEDGER_SHA256 = 'ffc47bbd4f4631e9ca45d16239335cb673ba2c9e6e16e8df1bd789ec95283b5a'

/**
 * The frozen document with its one plaintext body sealed, as an export carries it now. Shape errors
 * stop validation before the ledger is checked, so the ledger is read on this copy.
 */
function sealedFrozenDocument() {
  const document = structuredClone(frozenDocument)
  const message = document.content.messages[0]!
  message.body = {
    kind: 'sealed',
    sealed: {
      workspaceId: 'cp-workspace',
      messageId: message.messageId,
      field: 'body',
      ckv: 1,
      nonce: 'AAAAAAAAAAAAAAAA',
      ciphertext: 'UGxhbiB0aGUgZXhwb3J0Lg',
    },
  } as never
  return document
}

describe('frozen version-1 portable export ledger', () => {
  test('the frozen fixture is the captured ledger', () => {
    expect(frozenLedger).toHaveLength(15)
    expect(createHash('sha256').update(canonicalPortableJson(frozenLedger)).digest('hex')).toBe(
      FROZEN_LEDGER_SHA256
    )
  })

  test('the version-1 ledger constant still equals the frozen ledger byte for byte', () => {
    expect(canonicalPortableJson(PORTABLE_WORKSPACE_EXPORT_V1_EXCLUSIONS)).toBe(
      canonicalPortableJson(frozenLedger)
    )
  })

  test('an export written before the branding change still validates its ledger', () => {
    expect(canonicalPortableJson(frozenDocument.exclusions)).toBe(
      canonicalPortableJson(frozenLedger)
    )
    expect(validatePortableWorkspaceExport(sealedFrozenDocument()).ok).toBe(true)
  })

  test('its one plaintext body is refused, since a portable body is sealed', () => {
    const result = validatePortableWorkspaceExport(frozenDocument)
    expect(result.ok).toBe(false)
    if (!result.ok)
      expect(result.issues.map((issue) => issue.path)).toEqual([
        'document.content.messages[0].body.kind',
      ])
  })

  test('validation still rejects a document whose ledger wording differs', () => {
    const reworded = sealedFrozenDocument()
    const index = reworded.exclusions.findIndex((entry) => entry.reason.includes('Agent HQ'))
    expect(index).toBeGreaterThanOrEqual(0)
    reworded.exclusions[index]!.reason = reworded.exclusions[index]!.reason.replace(
      'Agent HQ',
      'Adea'
    )
    const result = validatePortableWorkspaceExport(reworded)
    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.issues.map((issue) => issue.path)).toContain('document.exclusions')
    }
  })

  test('a version-1 document upgrades with no artifacts and every live body missing', () => {
    const result = validatePortableWorkspaceExport(sealedFrozenDocument())
    expect(result.ok).toBe(true)
    if (!result.ok) return
    const upgraded = upgradePortableWorkspaceContent(result.document)
    expect(upgraded.artifacts).toEqual([])
    expect(upgraded.messages.every((message) => message.artifactIds.length === 0)).toBe(true)
    for (const ref of upgraded.contentRefs)
      expect(ref.bodyAvailabilityAtExport).toBe(ref.bodyState === 'deleted' ? 'deleted' : 'missing')
  })
})
