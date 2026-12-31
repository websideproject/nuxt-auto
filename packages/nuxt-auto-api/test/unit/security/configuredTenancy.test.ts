import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import Database from 'better-sqlite3'
import { drizzle } from 'drizzle-orm/better-sqlite3'
import { eq, or, relations, sql } from 'drizzle-orm'
import { integer, sqliteTable, text } from 'drizzle-orm/sqlite-core'
import type { ResourceAuthConfig } from '../../../src/runtime/types'
import { aggregateHandler } from '../../../src/runtime/server/handlers/aggregate'
import { createHandler } from '../../../src/runtime/server/handlers/create'
import { getHandler } from '../../../src/runtime/server/handlers/get'
import { listHandler } from '../../../src/runtime/server/handlers/list'
import { updateHandler } from '../../../src/runtime/server/handlers/update'
import { assertResourcePermission } from '../../../src/runtime/server/utils/permissions'
import { assertTenancyConfig, getTenancyConfig, resolveTenant } from '../../../src/runtime/server/utils/tenant'
import { createActivityFeedPlugin } from '../../../src/runtime/plugins/activityFeedPlugin'
import { createAuditLogPlugin } from '../../../src/runtime/plugins/auditLogPlugin'
import { createCachePlugin } from '../../../src/runtime/plugins/cachePlugin'
import { createSearchPlugin } from '../../../src/runtime/plugins/searchPlugin'
import { makeContext, OPEN, registryFor } from '../../helpers/context'

vi.stubGlobal('useRuntimeConfig', () => ({ public: {}, autoApi: {} }))

// An app that calls its tenant something else than the default, on the table and on the user.
const multiTenancy = { enabled: true, tenantIdField: 'tenantId', userTenantField: 'activeTenant' }

const tenantId = () => text('tenant_id')
const projects = sqliteTable('projects', { id: integer('id').primaryKey({ autoIncrement: true }), name: text('name').notNull(), tenantId: tenantId() })
const tasks = sqliteTable('tasks', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  title: text('title').notNull(),
  secret: text('secret'),
  projectId: integer('project_id'), // no foreign key in the database: the relation below says what it is
  tenantId: tenantId(),
})
const log = (name: string) => sqliteTable(name, {
  id: integer('id').primaryKey({ autoIncrement: true }),
  resource: text('resource'), operation: text('operation'), recordId: text('record_id'), userId: text('user_id'), message: text('message'),
  before: text('before'), after: text('after'), ip: text('ip'), timestamp: integer('timestamp', { mode: 'timestamp' }), tenantId: tenantId(),
})
const auditLogs = log('audit_logs')
const activities = log('activities')
const tasksRelations = relations(tasks, ({ one }) => ({ project: one(projects, { fields: [tasks.projectId], references: [projects.id] }) }))
const tables = { projects, tasks, auditLogs, activities }

describe('configured multi-tenancy', () => {
  let sqlite: any
  let db: any
  beforeEach(() => {
    sqlite = new Database(':memory:')
    const logTable = (name: string) => `CREATE TABLE ${name} (id INTEGER PRIMARY KEY AUTOINCREMENT, resource TEXT, operation TEXT, record_id TEXT, user_id TEXT, message TEXT, before TEXT, after TEXT, ip TEXT, timestamp INTEGER, tenant_id TEXT);`
    sqlite.exec(`
      CREATE TABLE projects (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, tenant_id TEXT);
      CREATE TABLE tasks (id INTEGER PRIMARY KEY AUTOINCREMENT, title TEXT NOT NULL, secret TEXT, project_id INTEGER, tenant_id TEXT);
      ${logTable('audit_logs')} ${logTable('activities')}
      INSERT INTO projects (name, tenant_id) VALUES ('ours', 't1'), ('theirs', 't2');
      INSERT INTO tasks (title, secret, project_id, tenant_id) VALUES ('one', 'blue', 1, 't1'), ('two', 'red', 2, 't2');
    `)
    db = drizzle(sqlite, { schema: { ...tables, tasksRelations } })
  })
  afterEach(() => sqlite.close())

  const ctx = (resource: string, over: any = {}) => {
    const { tenant, autoApi, ...rest } = over
    const c = makeContext({ db, schema: tables, resource, user: { id: 'u1', activeTenant: 't1' }, autoApi: { multiTenancy, ...autoApi }, ...rest, tenant })
    c.tenant = resolveTenant(c, getTenancyConfig(c))
    return c
  }
  const titles = async (over: any = {}) => ((await listHandler(ctx('tasks', { query: { sort: 'id' }, ...over }))).data as any[]).map(r => r.title)
  const filtered = (listFilter: ResourceAuthConfig['listFilter']) => ({ auth: { tasks: { ...OPEN, listFilter } } })

  describe('rows', () => {
    it('are the tenant\'s on every read, and none without a tenant', async () => {
      expect(await titles()).toEqual(['one'])
      expect((await aggregateHandler(ctx('tasks', { query: { aggregate: 'count' } })) as any).data[0].count).toBe(1)
      await expect(getHandler(ctx('tasks', { params: { id: '2' } }))).rejects.toMatchObject({ statusCode: 404 })
      expect(await titles({ user: { id: 'u9' } })).toEqual([])
    })

    it('a listFilter only narrows, whatever it returns', async () => {
      expect(await titles(filtered(() => undefined))).toEqual(['one'])
      expect(await titles(filtered(() => sql`1 = 1`))).toEqual(['one'])
      expect(await titles(filtered(t => or(eq(t.tenantId, 't1'), eq(t.tenantId, 't2'))))).toEqual(['one'])
      expect(await titles(filtered(t => eq(t.title, 'two')))).toEqual([])
    })

    it('of every tenant only with canAccessAllTenants', async () => {
      expect(await titles({ tenant: { id: '', field: 'tenantId', canAccessAllTenants: true } })).toEqual(['one', 'two'])
    })

    it('a tenant set by an extender under another column name still scopes', async () => {
      expect(await titles({ tenant: { id: 't1', field: 'organizationId', canAccessAllTenants: false } })).toEqual(['one'])
      expect(await titles({ tenant: { id: '', field: 'tenantId', canAccessAllTenants: false } })).toEqual([])
    })
  })

  describe('writes', () => {
    it('land in the caller\'s tenant, whatever the body says', async () => {
      const made: any = await createHandler(ctx('tasks', { body: { title: 'new', tenantId: 't2' } }))
      expect(made.data.tenantId).toBe('t1')
      const moved: any = await updateHandler(ctx('tasks', { params: { id: '1' }, body: { title: 'x', tenantId: 't2' } }))
      expect(moved.data.tenantId).toBe('t1')
    })

    it('cannot point at another tenant\'s row, also when only a relation says what the column is', async () => {
      const body = (projectId: number) => ({ body: { title: 'x', projectId } })
      await expect(createHandler(ctx('tasks', body(2)))).rejects.toMatchObject({ statusCode: 400 })
      await expect(updateHandler(ctx('tasks', { params: { id: '1' }, ...body(2) }))).rejects.toMatchObject({ statusCode: 400 })
      await expect(createHandler(ctx('tasks', body(1)))).resolves.toBeTruthy()
    })
  })

  it('assertResourcePermission with a record goes by the tenant, the listFilter and objectLevel', async () => {
    const check = (recordId: number, over: any = {}) => assertResourcePermission('tasks', 'update', ctx('projects', over), { recordId })
    await expect(check(1)).resolves.toBeUndefined()
    await expect(check(2)).rejects.toMatchObject({ statusCode: 404 })
    await expect(check(1, filtered(t => eq(t.title, 'nothing')))).rejects.toMatchObject({ statusCode: 404 })
    await expect(check(1, { auth: { tasks: { ...OPEN, objectLevel: () => false } } })).rejects.toMatchObject({ statusCode: 403 })
  })

  describe('a config that can\'t do what it says is refused', () => {
    const check = (config: any, auth = {}) => assertTenancyConfig(registryFor({ projects, tasks, plans }, auth), config)
    const plans = sqliteTable('plans', { id: integer('id').primaryKey() })
    let warn: any
    beforeEach(() => {
      warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    })
    afterEach(() => warn.mockRestore())

    it('a column no table has, or a scoped resource without it', () => {
      expect(() => check({ enabled: true, tenantIdField: 'tenant' })).toThrow('no registered table has a \'tenant\' column')
      expect(() => check({ ...multiTenancy, scopedResources: ['tasks', 'plans', 'typo'] })).toThrow('plans, typo')
      expect(() => check({ enabled: false, tenantIdField: 'tenant' })).not.toThrow()
      expect(() => assertTenancyConfig({}, multiTenancy)).not.toThrow()
    })

    it('and a table every tenant sees whole is named, unless that is said', () => {
      check(multiTenancy)
      expect(warn).toHaveBeenCalledOnce()
      expect(warn.mock.calls[0][0]).toContain('plans have no \'tenantId\' column')
      warn.mockClear()
      check({ ...multiTenancy, excludedResources: ['plans'] })
      check(multiTenancy, { plans: { ...OPEN, listFilter: () => undefined } })
      expect(warn).not.toHaveBeenCalled()
    })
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
    const autoApi = { hiddenFields: { resources: { tasks: ['secret'] } } }

    it('a log entry belongs to the tenant, and an audit entry holds no hidden field', async () => {
      for (const plugin of [createAuditLogPlugin({ async: false }), createActivityFeedPlugin()]) {
        const { hooks } = await setup(plugin)
        const c = ctx('tasks', { autoApi })
        await hooks.beforeUpdate?.(1, {}, c)
        await hooks.afterUpdate({ id: 1, title: 'new', secret: 'green' }, c)
      }
      await vi.waitFor(async () => expect((await db.select().from(activities))[0]?.tenantId).toBe('t1'))
      const [entry] = await db.select().from(auditLogs)
      expect(entry.tenantId).toBe('t1')
      expect(JSON.parse(entry.before)).toMatchObject({ title: 'one' })
      expect(entry.before + entry.after).not.toMatch(/blue|green/)
    })

    it('search does not match on a column the caller cannot read', async () => {
      const { hooks } = await setup(createSearchPlugin({ resources: { tasks: { fields: ['title', 'secret'] } } }))
      const c = ctx('tasks', { autoApi, query: { q: 'blue' } })
      await hooks.beforeList(c)
      expect(await db.select().from(tasks).where((c as any).additionalFilters[0])).toEqual([])
    })

    it('a cached answer is for the caller as they are now: another role or token of theirs asks again', async () => {
      const { middleware } = await setup(createCachePlugin())
      const as = (permissions: string[], over: any = {}) => Object.assign(ctx('tasks', { permissions }), over)
      await middleware['cache-write'].handler(as(['tasks:read', 'tasks:secret'], { result: { data: ['everything'] } }))
      const again = as(['tasks:read', 'tasks:secret'])
      await middleware['cache-read'].handler(again)
      expect(again.shortCircuit).toEqual({ data: { data: ['everything'] } })
      const token = as(['tasks:read'])
      await middleware['cache-read'].handler(token)
      expect(token.shortCircuit).toBeUndefined()
    })
  })
})
