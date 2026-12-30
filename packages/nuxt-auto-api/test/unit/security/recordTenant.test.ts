import { describe, expect, it } from 'vitest'
import { sqliteTable, text } from 'drizzle-orm/sqlite-core'
import { assertResourcePermission } from '../../../src/runtime/server/utils/permissions'

const posts = sqliteTable('posts', { id: text('id').primaryKey(), organizationId: text('organization_id') })
const context = (row: any, objectLevel?: any) => ({
  resource: '', user: { id: 'u1' }, permissions: ['posts:update'], schema: { posts },
  registry: { posts: { schema: posts, authorization: { permissions: { update: 'posts:update' }, objectLevel } } },
  runtimeConfig: { autoApi: { multiTenancy: { enabled: true } } },
  tenant: { id: 'org-a', field: 'organizationId', canAccessAllTenants: false },
  db: { select: () => ({ from: () => ({ where: () => ({ limit: async () => row ? [row] : [] }) }) }) },
}) as any

describe('assertResourcePermission with a record', () => {
  it('another organization\'s row is a 404, also on a resource with no objectLevel rule', async () => {
    await expect(assertResourcePermission('posts', 'update', context({ id: 'p1', organizationId: 'org-b' }), { recordId: 'p1' })).rejects.toMatchObject({ statusCode: 404 })
  })
  it('the caller\'s own row passes, and still answers to objectLevel', async () => {
    const own = { id: 'p1', organizationId: 'org-a' }
    await expect(assertResourcePermission('posts', 'update', context(own), { recordId: 'p1' })).resolves.toBeUndefined()
    await expect(assertResourcePermission('posts', 'update', context(own, () => false), { recordId: 'p1' })).rejects.toMatchObject({ statusCode: 403 })
  })
})
