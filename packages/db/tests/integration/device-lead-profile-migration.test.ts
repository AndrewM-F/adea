import { describe, expect, test } from 'bun:test'
import { DEVICE_LEAD_PROFILE_PIN, isDeviceLeadProfilePin } from '@adea-ai/types'
import { directFixtureUrl, withFixtureSession } from '../fixtures/fixture-session'

const connectionUrl = process.env.DATABASE_URL

describe.skipIf(!connectionUrl)('device lead profile pin migration', () => {
  test('re-pins placeholder leads to the device profile and leaves every other agent untouched', async () => {
    await withFixtureSession(directFixtureUrl(), async (client) => {
      const fixtureSchema = 'pg_temp'
      const namespace = client(fixtureSchema)
      const workspaceId = crypto.randomUUID()
      const otherWorkspaceId = crypto.randomUUID()
      const leadId = crypto.randomUUID()
      const repinnedLeadId = crypto.randomUUID()
      const hostedId = crypto.randomUUID()
      const partialId = crypto.randomUUID()
      // Session-local copy: the runtime role has TEMP but not database CREATE.
      await client`create temporary table agents (like app.agents including defaults including constraints)`
      const placeholderAt = new Date('2026-01-01T00:00:00.000Z')
      await client`insert into ${namespace}.agents (id,workspace_id,is_workspace_lead,name,profile_id,profile_version,profile_state,profile_revision,revision,created_at,updated_at) values
        (${leadId},${workspaceId},true,'Workspace lead','workspace-lead-unconfigured','unconfigured','missing',0,2,${placeholderAt},${placeholderAt}),
        (${repinnedLeadId},${otherWorkspaceId},true,'Workspace lead','workspace-lead-unconfigured','unconfigured','missing',3,0,${placeholderAt},${placeholderAt}),
        (${hostedId},${workspaceId},false,'Engineer','prf_01JABCDEF0123456789ABCDEFG','pfv_01JABCDEF0123456789ABCDEFG','deprecated',5,1,${placeholderAt},${placeholderAt}),
        (${partialId},${workspaceId},false,'Partial','workspace-lead-unconfigured','1','missing',0,0,${placeholderAt},${placeholderAt})`
      const untouchedBefore =
        await client`select * from ${namespace}.agents where id in (${hostedId},${partialId}) order by id`

      const migration = await Bun.file(
        new URL('../../drizzle/0072_device_lead_profile_pin.sql', import.meta.url)
      ).text()
      expect(migration).not.toMatch(/\bdelete\b|\binsert\b|\bdrop\b|\balter\b/iu)
      // Apply the reviewed SQL to the session-local copy.
      await client.unsafe(migration.replaceAll('"app"', `"${fixtureSchema}"`))

      const leads =
        await client`select id,profile_id,profile_version,profile_state,profile_revision,revision,name,updated_at from ${namespace}.agents where id in (${leadId},${repinnedLeadId})`
      const byId = new Map(leads.map((row) => [row.id as string, row]))
      for (const [id, revision, agentRevision] of [
        [leadId, 1, 2],
        [repinnedLeadId, 4, 0],
      ] as const) {
        // 0072 pinned the first built-in version; it stays the device lead after later versions.
        expect(byId.get(id)).toMatchObject({
          profile_id: DEVICE_LEAD_PROFILE_PIN.profileId,
          profile_version: 'pfv_01K8Z0CTYEAD0000000000000A',
          profile_state: 'available',
          profile_revision: revision,
          revision: agentRevision,
          name: 'Workspace lead',
        })
        expect(
          isDeviceLeadProfilePin({
            profileId: byId.get(id)!.profile_id as string,
            profileVersion: byId.get(id)!.profile_version as string,
          })
        ).toBe(true)
        expect((byId.get(id)!.updated_at as Date).getTime()).toBeGreaterThan(
          placeholderAt.getTime()
        )
      }
      expect(
        await client`select * from ${namespace}.agents where id in (${hostedId},${partialId}) order by id`
      ).toEqual(untouchedBefore)
      expect(await client`select id from ${namespace}.agents`).toHaveLength(4)
      expect(
        await client`select id from ${namespace}.agents where profile_id = 'workspace-lead-unconfigured' and profile_version = 'unconfigured'`
      ).toHaveLength(0)

      // Rerunning the migration is a no-op: nothing is left on the placeholder pin.
      const settled = await client`select * from ${namespace}.agents order by id`
      await client.unsafe(migration.replaceAll('"app"', `"${fixtureSchema}"`))
      expect(await client`select * from ${namespace}.agents order by id`).toEqual(settled)
    })
  })
})
