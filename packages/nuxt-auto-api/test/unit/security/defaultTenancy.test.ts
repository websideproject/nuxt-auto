import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import Database from 'better-sqlite3'
import { drizzle } from 'drizzle-orm/better-sqlite3'
import { eq, isNull, or, relations, sql } from 'drizzle-orm'
import { integer, sqliteTable, text } from 'drizzle-orm/sqlite-core'
import type { ResourceAuthConfig } from '../../../src/runtime/types'
import { aggregateHandler } from '../../../src/runtime/server/handlers/aggregate'
import { createHandler } from '../../../src/runtime/server/handlers/create'
import { getHandler } from '../../../src/runtime/server/handlers/get'
import { listHandler } from '../../../src/runtime/server/handlers/list'
import { updateHandler } from '../../../src/runtime/server/handlers/update'
import { assertResourcePermission } from '../../../src/runtime/server/utils/permissions'
import { openOwnedResources } from '../../../src/runtime/server/utils/openRows'
import { getTenancyConfig, resolveTenant } from '../../../src/runtime/server/utils/tenant'
import { createAuditLogPlugin } from '../../../src/runtime/plugins/auditLogPlugin'
import { createCachePlugin } from '../../../src/runtime/plugins/cachePlugin'
import { createSearchPlugin } from '../../../src/runtime/plugins/searchPlugin'
import { makeContext, OPEN } from '../../helpers/context'

vi.stubGlobal('useRuntimeConfig', () => ({ public: {}, autoApi: {} }))

const org = () => text('organization_id')
const projects = sqliteTable('projects', { id: integer('id').primaryKey({ autoIncrement: true }), name: text('name').notNull(), organizationId: org() })
const tasks = sqliteTable('tasks', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  title: text('title').notNull(),
  secret: text('secret'),
  projectId: integer('project_id'), // no foreign key in the database: the relation below says what it is
  organizationId: org(),
})
const auditLogs = sqliteTable('audit_logs', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  resource: text('resource'), operation: text('operation'), recordId: text('record_id'), userId: text('user_id'),
  before: text('before'), after: text('after'), ip: text('ip'), timestamp: integer('timestamp', { mode: 'timestamp' }), organizationId: org(),
})
const tasksRelations = relations(tasks, ({ one }) => ({ project: one(projects, { fields: [tasks.projectId], references: [projects.id] }) }))
const tables = { projects, tasks, auditLogs }

describe('tenancy with nothing configured', () => {
  let sqlite: any
  let db: any
  beforeEach(() => {
    sqlite = new Database(':memory:')
    sqlite.exec(`
      CREATE TABLE projects (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, organization_id TEXT);
      CREATE TABLE tasks (id INTEGER PRIMARY KEY AUTOINCREMENT, title TEXT NOT NULL, secret TEXT, project_id INTEGER, organization_id TEXT);
      CREATE TABLE audit_logs (id INTEGER PRIMARY KEY AUTOINCREMENT, resource TEXT, operation TEXT, record_id TEXT, user_id TEXT, before TEXT, after TEXT, ip TEXT, timestamp INTEGER, organization_id TEXT);
      INSERT INTO projects (name, organization_id) VALUES ('ours', 'o1'), ('theirs', 'o2'), ('template', NULL);
      INSERT INTO tasks (title, secret, project_id, organization_id) VALUES ('t1', 'blue', 1, 'o1'), ('t2', 'red', 2, 'o2'), ('shared', NULL, NULL, NULL);
    `)
    db = drizzle(sqlite, { schema: { ...tables, tasksRelations } })
  })
  afterEach(() => sqlite.close())

  const ctx = (resource: string, over: any = {}) => {
    const c = makeContext({ db, schema: tables, resource, user: { id: 'u1', organizationId: 'o1' }, autoApi: { multiTenancy: undefined }, ...over })
    c.tenant = resolveTenant(c, getTenancyConfig(c))
    return c
  }
  const names = async (resource: string, over: any = {}) => ((await listHandler(ctx(resource, { query: { sort: 'id' }, ...over }))).data as any[]).map(r => r.title ?? r.name)
  const filtered = (listFilter: ResourceAuthConfig['listFilter']) => ({ auth: { tasks: { ...OPEN, listFilter } } })

  it('scopes every read, and answers nothing without a tenant', async () => {
    expect(await names('tasks')).toEqual(['t1'])
    expect((await aggregateHandler(ctx('tasks', { query: { aggregate: 'count' } })) as any).data[0].count).toBe(1)
    await expect(getHandler(ctx('tasks', { params: { id: '2' } }))).rejects.toMatchObject({ statusCode: 404 })
    expect(await names('tasks', { user: { id: 'u9' } })).toEqual([])
    expect(await names('tasks', { user: null })).toEqual([])
  })

  it('a filter that returns nothing, or says nothing about tenants, stays inside the tenant', async () => {
    expect(await names('tasks', filtered(() => undefined))).toEqual(['t1'])
    expect(await names('tasks', filtered(() => sql`1 = 1`))).toEqual(['t1'])
    expect(await names('tasks', filtered(t => eq(t.title, 't2')))).toEqual([])
  })

  it('a filter on the tenant column decides by itself (shared rows)', async () => {
    expect(await names('tasks', filtered((t, c) => or(eq(t.organizationId, c.user!.organizationId as string), isNull(t.organizationId))))).toEqual(['t1', 'shared'])
  })

  it('crosses tenants only by the named switch, or with tenancy off', async () => {
    const operator = ctx('tasks', { query: { sort: 'id' } })
    operator.tenant = { id: 'o1', field: 'organizationId', canAccessAllTenants: true }
    expect(((await listHandler(operator)).data as any[]).length).toBe(3)
    expect((await names('tasks', { autoApi: { multiTenancy: { enabled: false } } })).length).toBe(3)
    expect((await names('tasks', { autoApi: { multiTenancy: { excludedResources: ['tasks'] } } })).length).toBe(3)
  })

  it('an organization\'s API token stays in it, whatever the filter says', async () => {
    const c = ctx('tasks', filtered(t => isNull(t.organizationId)))
    c.tenant = { id: 'o1', field: 'organizationId', canAccessAllTenants: false }
    expect((await listHandler(c)).data).toEqual([])
  })

  it('the tenant column is the server\'s, on create and update', async () => {
    const made: any = await createHandler(ctx('tasks', { body: { title: 'new', organizationId: 'o2' } }))
    expect(made.data.organizationId).toBe('o1')
    const moved: any = await updateHandler(ctx('tasks', { params: { id: '1' }, body: { title: 'x', organizationId: 'o2' } }))
    expect(moved.data.organizationId).toBe('o1')
  })

  it('a row cannot point at another tenant\'s, also when only a relation says what the column is', async () => {
    const body = (projectId: number) => ({ body: { title: 'x', projectId } })
    await expect(createHandler(ctx('tasks', body(2)))).rejects.toMatchObject({ statusCode: 400 })
    await expect(updateHandler(ctx('tasks', { params: { id: '1' }, ...body(2) }))).rejects.toMatchObject({ statusCode: 400 })
    await expect(createHandler(ctx('tasks', body(1)))).resolves.toBeTruthy()

    // A target that shares rows on purpose can be pointed at where it is visible.
    const shares = { auth: { projects: { ...OPEN, listFilter: (t: any) => or(eq(t.organizationId, 'o1'), isNull(t.organizationId)) } } }
    await expect(createHandler(ctx('tasks', { ...body(3), ...shares }))).resolves.toBeTruthy()
    await expect(createHandler(ctx('tasks', { ...body(2), ...shares }))).rejects.toMatchObject({ statusCode: 400 })
  })

  it('assertResourcePermission with a record goes by the filter too', async () => {
    const c = ctx('projects', { auth: { tasks: { ...OPEN, listFilter: (t: any) => eq(t.title, 'nothing') } } })
    await expect(assertResourcePermission('tasks', 'update', c, { recordId: 1 })).rejects.toMatchObject({ statusCode: 404 })
    await expect(assertResourcePermission('tasks', 'update', ctx('projects'), { recordId: 2 })).rejects.toMatchObject({ statusCode: 404 })
    await expect(assertResourcePermission('tasks', 'update', ctx('projects'), { recordId: 1 })).resolves.toBeUndefined()
  })

  describe('plugins', () => {
    const setup = async (plugin: any) => {
      const got: any = { hooks: {}, middleware: {} }
      await plugin.runtimeSetup({
        addGlobalHook: (h: any) => Object.assign(got.hooks, h), addHook: (_r: string, h: any) => Object.assign(got.hooks, h),
        addMiddleware: (m: any) => { got.middleware[m.name] = m }, logger: { info() {} },
      })
      return got
    }
    const hiding = { hiddenFields: { resources: { tasks: ['secret'] } }, multiTenancy: undefined }

    it('an audit entry belongs to the tenant and holds no hidden field', async () => {
      const { hooks } = await setup(createAuditLogPlugin({ async: false }))
      const c = ctx('tasks', { autoApi: hiding })
      await hooks.beforeUpdate(1, {}, c)
      await hooks.afterUpdate({ id: 1, title: 'new', secret: 'green' }, c)
      const [entry] = await db.select().from(auditLogs)
      expect(entry.organizationId).toBe('o1')
      expect(JSON.parse(entry.before)).toMatchObject({ title: 't1' })
      expect(entry.before + entry.after).not.toMatch(/blue|green/)
    })

    it('search does not match on a column the caller cannot read', async () => {
      const { hooks } = await setup(createSearchPlugin({ resources: { tasks: { fields: ['title', 'secret'] } } }))
      const c = ctx('tasks', { autoApi: hiding, query: { q: 'blue' } })
      await hooks.beforeList(c)
      expect((await db.select().from(tasks).where((c as any).additionalFilters[0]))).toEqual([])
    })

    it('a cached answer is one caller\'s as they are now: another role or token of theirs asks again', async () => {
      const { middleware } = await setup(createCachePlugin())
      const as = (permissions: string[], over: any = {}) => Object.assign(ctx('tasks', { permissions }), over)
      const full = as(['tasks:read', 'tasks:secret'], { result: { data: ['everything'] } })
      await middleware['cache-write'].handler(full)
      const again = as(['tasks:read', 'tasks:secret'])
      await middleware['cache-read'].handler(again)
      expect(again.shortCircuit).toEqual({ data: { data: ['everything'] } })
      const token = as(['tasks:read'])
      await middleware['cache-read'].handler(token)
      expect(token.shortCircuit).toBeUndefined()
    })
  })

  it('names the resources whose rows have an owner and no rule about it', () => {
    const notes = sqliteTable('notes', { id: integer('id').primaryKey(), userId: text('user_id') })
    const reg = (authorization: any, schema: any = notes) => ({ notes: { schema, authorization } })
    const signedIn = { permissions: { read: (c: any) => !!c.user } }
    expect(openOwnedResources(reg(signedIn), undefined)).toEqual([{ resource: 'notes', column: 'userId' }])
    expect(openOwnedResources(reg({ permissions: { read: true } }), undefined)).toEqual([])
    expect(openOwnedResources(reg({ ...signedIn, listFilter: () => undefined }), undefined)).toEqual([])
    expect(openOwnedResources(reg(signedIn, tasks), undefined)).toEqual([])
  })
})
