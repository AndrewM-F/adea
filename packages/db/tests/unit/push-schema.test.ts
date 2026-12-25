import { expect, test } from 'bun:test'
import { getTableConfig } from 'drizzle-orm/pg-core'

import { pushDevices, pushNotices } from '../../src/schema'

const shape = (table: Parameters<typeof getTableConfig>[0]) => {
  const { checks, foreignKeys, uniqueConstraints } = getTableConfig(table)
  return {
    checks: checks.map((row) => row.name).toSorted(),
    owners: foreignKeys.map((key) => [
      getTableConfig(key.reference().foreignTable).name,
      key.onDelete,
    ]),
    unique: uniqueConstraints.map((row) => row.columns.map((column) => column.name)),
  }
}

test('an address belongs to one device, which goes with its account', () => {
  expect(shape(pushDevices)).toEqual({
    checks: [
      'push_devices_address_bounded',
      'push_devices_channel_ios',
      'push_devices_counts_nonnegative',
      'push_devices_platform_known',
    ],
    owners: [['users', 'cascade']],
    unique: [['address']],
  })
})

test('one fact is one notice per person, and goes with the account or the workspace', () => {
  expect(shape(pushNotices)).toEqual({
    checks: ['push_notices_event_key_bounded', 'push_notices_links_bounded'],
    owners: [
      ['users', 'cascade'],
      ['workspaces', 'cascade'],
    ],
    unique: [['user_id', 'event_key']],
  })
})
