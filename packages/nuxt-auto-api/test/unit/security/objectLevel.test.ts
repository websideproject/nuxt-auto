import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { eq } from 'drizzle-orm'
import { aggregateHandler } from '../../../src/runtime/server/handlers/aggregate'
import { listHandler } from '../../../src/runtime/server/handlers/list'
import { makeContext, OPEN } from '../../helpers/context'
import * as baseSchema from '../../helpers/schema'
import { setupTestDatabase } from '../../helpers/setup'

vi.stubGlobal('useRuntimeConfig', () => ({ public: {}, autoApi: {} }))

const { users, posts, comments } = baseSchema
const resources = { users, posts, comments }

describe('objectLevel rules', () => {
  let db: any
  let sqlite: any
  beforeEach(async () => {
    ({ db, sqlite } = await setupTestDatabase(baseSchema))
    const [a, b] = await db.insert(users).values([{ email: 'a@t', name: 'Ann', password: 'x' }, { email: 'b@t', name: 'Bo', password: 'x' }]).returning()
    await db.insert(posts).values([{ title: 'one', userId: a.id, organizationId: 'o1' }, { title: 'two', userId: b.id, organizationId: 'o2' }])
  })
  afterEach(() => sqlite.close())

  // Shown only to rows whose email says so: a column the include below doesn't name.
  const onlyAnn = { ...OPEN, objectLevel: (row: any) => row.email === 'a@t' }

  it('judge an included row whole when the include names only some fields', async () => {
    const r: any = await listHandler(makeContext({ db, schema: resources, resource: 'posts', query: { sort: 'id', include: 'author[id,name]' }, auth: { users: onlyAnn } }))
    expect(r.data[0].author).toEqual({ id: 1, name: 'Ann' })
    expect(r.data[1].author).toBeNull()

    // A rule that hides on a column: with the column missing it would have passed.
    const hideBo = { ...OPEN, objectLevel: (row: any) => row.email !== 'b@t' }
    const h: any = await listHandler(makeContext({ db, schema: resources, resource: 'posts', query: { sort: 'id', include: 'author[id,name]' }, auth: { users: hideBo } }))
    expect(h.data.map((p: any) => p.author)).toEqual([{ id: 1, name: 'Ann' }, null])
  })

  it('refuse aggregates where they are the only row rule', async () => {
    const posts1 = { ...OPEN, objectLevel: (row: any) => row.organizationId === 'o1' }
    const ctx = (query: any, auth: any) => makeContext({ db, schema: resources, resource: 'posts', query, auth: { posts: auth } })
    await expect(aggregateHandler(ctx({ aggregate: 'count' }, posts1))).rejects.toMatchObject({ statusCode: 403 })
    await expect(listHandler(ctx({ aggregate: 'count' }, posts1))).rejects.toMatchObject({ statusCode: 403 })

    const both = { ...posts1, listFilter: (t: any) => eq(t.organizationId, 'o1') }
    const r: any = await aggregateHandler(ctx({ aggregate: 'count' }, both))
    expect(r.data[0].count).toBe(1)
  })
})
