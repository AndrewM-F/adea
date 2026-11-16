import { expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { getTableConfig } from 'drizzle-orm/pg-core'
import { publicationRefusalBindingMatches } from '../../src/lead-publication-refusal-binding'
import { leadPublicationRefusals } from '../../src/schema/lead-publication-refusals'

const subject = {
  workspaceId: 'wsp_a',
  dispatchId: `dispatch_${'a'.repeat(32)}`,
  preparationRef: `prep_${'b'.repeat(32)}`,
}
const child = `dlg_${'0'.repeat(26)}`
function refusal(delegationId?: string) {
  const query = {
    schemaVersion: 'pi-publication-refusal-query/v1',
    kind: delegationId ? 'child' : 'lead',
    ...subject,
    principalId: 'svc_pi-relay',
    delegationId: delegationId ?? null,
  }
  const canonical = `{${Object.keys(query)
    .toSorted()
    .map((key) => `${JSON.stringify(key)}:${JSON.stringify(query[key as keyof typeof query])}`)
    .join(',')}}`
  return {
    code: delegationId
      ? ('PI_CHILD_PUBLICATION_REFUSED' as const)
      : ('PI_LEAD_PUBLICATION_REFUSED' as const),
    reasonCode: 'RESULT_NOT_PUBLISHABLE',
    refusalId: `sha256:${createHash('sha256').update(canonical).digest('hex')}`,
  }
}
test('lead and child refusals bind exactly to the authorized request, not another turn or child', () => {
  expect(publicationRefusalBindingMatches(refusal(), subject)).toBe(true)
  expect(
    publicationRefusalBindingMatches(refusal(child), { ...subject, delegationId: child })
  ).toBe(true)
  for (const field of ['workspaceId', 'dispatchId', 'preparationRef'] as const) {
    expect(publicationRefusalBindingMatches(refusal(), { ...subject, [field]: 'different' })).toBe(
      false
    )
    expect(
      publicationRefusalBindingMatches(refusal(child), {
        ...subject,
        [field]: 'different',
        delegationId: child,
      })
    ).toBe(false)
  }
  expect(
    publicationRefusalBindingMatches(refusal(child), {
      ...subject,
      delegationId: `dlg_${'1'.repeat(26)}`,
    })
  ).toBe(false)
  expect(publicationRefusalBindingMatches(refusal(child), subject)).toBe(false)
  expect(publicationRefusalBindingMatches(refusal(), { ...subject, delegationId: child })).toBe(
    false
  )
  expect(
    publicationRefusalBindingMatches({ ...refusal(), reasonCode: 'unbounded text' }, subject)
  ).toBe(false)
})
test('refusal schema has independent identity and retained evidence, never a success message receipt', () => {
  const table = getTableConfig(leadPublicationRefusals)
  expect(table.primaryKeys[0]!.columns.map((c) => c.name)).toEqual(['intent_id', 'subject'])
  expect(table.columns.some((c) => c.name === 'evidence')).toBe(true)
  expect(table.columns.some((c) => c.name === 'message_id')).toBe(false)
  expect(table.foreignKeys).toHaveLength(1)
  expect(table.foreignKeys[0]!.reference().foreignColumns[0]!.name).toBe('id')
  expect(table.checks).toHaveLength(3)
})
