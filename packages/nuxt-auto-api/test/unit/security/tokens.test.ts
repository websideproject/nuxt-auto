import { createHash } from 'node:crypto'
import { describe, expect, it, vi } from 'vitest'
import { integer, sqliteTable, text } from 'drizzle-orm/sqlite-core'
import { createApiTokenPlugin, parseScopes } from '../../../src/runtime/plugins/apiTokenPlugin'

vi.mock('h3', async importOriginal => ({
  ...(await importOriginal<typeof import('h3')>()),
  getHeader: (event: any, name: string) => event.headers[name.toLowerCase()],
}))

const apiKeys = sqliteTable('api_keys', {
  id: integer('id').primaryKey(), key: text('key'), userId: text('user_id'), scopes: text('scopes'), deletedAt: integer('deleted_at', { mode: 'timestamp' }),
})
const users = sqliteTable('users', { id: text('id').primaryKey() })

/** Signs a request in with a token whose stored row is `row`; the row can change between requests. */
async function setup(row: Record<string, any>) {
  const hooks: Record<string, any> = {}
  let extend: any
  await createApiTokenPlugin({ resources: { apiKeys: { scopeField: 'scopes' } }, getPermissions: () => ['posts:read', 'posts:delete'] }).runtimeSetup!({
    addHook: (r: string, h: any) => { hooks[r] = h },
    addMiddleware() {}, addServerHandler() {},
    extendContext: (fn: any) => { extend = fn },
    logger: { info() {}, warn() {}, error() {}, debug() {} },
  } as any)
  const stored: Record<string, any> = { id: 1, key: createHash('sha256').update('raw').digest('hex'), userId: 'u1', deletedAt: null, ...row }
  const db = { select: () => ({ from: (t: any) => ({ where: async () => t === apiKeys ? [stored] : [{ id: 'u1' }] }) }) }
  const request = async () => {
    const context: any = { db, schema: { apiKeys, users }, event: { headers: { authorization: 'Bearer raw' } }, permissions: [] }
    await extend(context)
    return context
  }
  return { stored, hooks: hooks.apiKeys, request }
}

describe('token scopes that cannot be read', () => {
  it('an empty column is an unlimited token; anything unreadable covers nothing', () => {
    expect(parseScopes(null)).toBeNull()
    expect(parseScopes('["posts:read"]')).toEqual(['posts:read'])
    for (const bad of ['', 'posts:read', '{"a":1}', '"*"', {}, 7]) expect(parseScopes(bad)).toEqual([])
  })

  it('such a token signs in with no permissions', async () => {
    const { request } = await setup({ scopes: 'posts:read' })
    expect((await request()).permissions).toEqual([])
  })
})

describe('changed and deleted tokens', () => {
  it('a token in the trash does not sign in', async () => {
    const { request } = await setup({ scopes: null, deletedAt: new Date() })
    expect((await request()).user).toBeUndefined()
  })

  it('narrowed scopes count on the next request, not when the cache expires', async () => {
    const { stored, hooks, request } = await setup({ scopes: '["posts:read","posts:delete"]' })
    expect((await request()).permissions).toEqual(['posts:read', 'posts:delete'])
    stored.scopes = '["posts:read"]'
    hooks.afterUpdate({ ...stored }, {})
    expect((await request()).permissions).toEqual(['posts:read'])
  })
})
