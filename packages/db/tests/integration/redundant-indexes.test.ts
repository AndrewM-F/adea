import { afterAll, beforeAll, expect, test } from 'bun:test'
import { createDatabase, type DatabaseConnection } from '../../src/connection'

let connection: DatabaseConnection
beforeAll(() => {
  if (process.env.DATABASE_URL) connection = createDatabase(process.env.DATABASE_URL)
})
afterAll(async () => {
  await connection?.close()
})

test.skipIf(!process.env.DATABASE_URL)(
  'no plain index repeats the leading columns of another index or contains a unique key',
  async () => {
    // A plain index whose columns open another index adds write cost and no plan the other cannot
    // serve, and one that holds a whole unique key finds at most the row that key finds.
    const redundant = await connection.client<Array<{ redundant: string; coveredBy: string }>>`
      with idx as (
        select i.indexrelid, i.indrelid, c.relname as name, i.indisunique as uniq,
          i.indpred is not null as partial, i.indexprs is not null as expr,
          (select array_agg(a.attname order by k.ord)
             from unnest(i.indkey::int2[]) with ordinality k(attnum, ord)
             join pg_attribute a on a.attrelid = i.indrelid and a.attnum = k.attnum
             where k.ord <= i.indnkeyatts) as cols
        from pg_index i
        join pg_class c on c.oid = i.indexrelid
        join pg_namespace n on n.oid = c.relnamespace
        where n.nspname = 'app' and c.relam = (select oid from pg_am where amname = 'btree')
      )
      select r.name as redundant, o.name as "coveredBy"
      from idx r join idx o on o.indrelid = r.indrelid and o.indexrelid <> r.indexrelid
      where not r.uniq and not r.partial and not r.expr and not o.partial and not o.expr
        and (
          (cardinality(o.cols) >= cardinality(r.cols) and o.cols[1:cardinality(r.cols)] = r.cols)
          or (o.uniq and cardinality(o.cols) <= cardinality(r.cols)
            and r.cols[1:cardinality(o.cols)] @> o.cols)
        )
      order by 1
    `
    expect(redundant).toEqual([])
  }
)

test.skipIf(!process.env.DATABASE_URL)(
  'group admissions are indexed by the admitted user',
  async () => {
    const [row] = await connection.client<Array<{ indexdef: string }>>`
      select indexdef from pg_indexes
      where schemaname = 'app' and indexname = 'group_admissions_user_idx'
    `
    expect(row?.indexdef).toContain('(user_id, workspace_id)')
    expect(row?.indexdef).toContain("principal_kind = 'user'")
  }
)
