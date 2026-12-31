import type { H3Event } from 'h3'
import { getQuery, getRouterParam, createError } from 'h3'
import { createAuthorizationMiddleware } from '../middleware/authz'
import { createValidationMiddleware } from '../middleware/validate'
import { schemasFor } from '../validation/schemaGenerator'
import { getAuthConfig } from '../utils/authConfig'
import { getTenancyConfig, isTenantScoped, resolveTenant } from '../utils/tenant'
import { getDatabaseAdapter } from '../database'
import { getMiddlewareForStage, getContextExtenders } from '../plugins/pluginRegistry'
import type { HandlerContext, ResourceAuthConfig } from '../../types'
import type { MiddlewareStage } from '../../types/plugin'
import { useRuntimeConfig } from '#nuxt-auto-api-nitro'

type Operation = HandlerContext['operation']

/**
 * Resource name of a generated route. Routes are `{prefix}/{resource}`, `/{resource}/:id`,
 * `/{resource}/{bulk|aggregate|permissions}`, `/{resource}/:id/restore` and
 * `/{resource}/:id/relations/...` — so the resource is the segment right after the prefix.
 */
export function resourceFromPath(event: H3Event, prefix: string): string | undefined {
  const path = event.path.split('?')[0] || ''
  const base = prefix.replace(/\/+$/, '')
  if (!path.startsWith(`${base}/`)) return undefined
  const segment = path.slice(base.length + 1).split('/')[0]
  return segment ? decodeURIComponent(segment) : undefined
}

/** Names that reach an object's prototype. Never a column, so never valid in a filter. */
const RESERVED_KEYS = new Set(['__proto__', 'constructor', 'prototype'])

/**
 * `?filter[status]=open&filter[views][$gt]=10` → `{ status: 'open', views: { $gt: '10' } }`.
 * A JSON `?filter=` wins when both are present.
 */
export function normalizeQuery(query: Record<string, any>): Record<string, any> {
  const out: Record<string, any> = {}
  // No prototype: a key from the URL only ever names an own property of this object.
  const emptyNode = (): Record<string, any> => Object.create(null)
  let bracketFilter: Record<string, any> | undefined
  for (const [key, value] of Object.entries(query)) {
    const m = /^filter((?:\[[^\]]*\])+)$/.exec(key)
    if (!m) {
      out[key] = value
      continue
    }
    const path = [...m[1]!.matchAll(/\[([^\]]*)\]/g)].map(x => x[1]!)
    if (path.some(segment => RESERVED_KEYS.has(segment))) throw createError({ statusCode: 400, message: 'Invalid filter' })
    bracketFilter ??= emptyNode()
    let node = bracketFilter
    for (let i = 0; i < path.length - 1; i++) {
      const next = (node[path[i]!] ??= emptyNode())
      // `?filter[a]=1&filter[a][$gt]=2`: `a` is already a plain value.
      if (typeof next !== 'object') throw createError({ statusCode: 400, message: 'Invalid filter' })
      node = next
    }
    node[path[path.length - 1]!] = value
  }
  if (bracketFilter && out.filter === undefined) out.filter = bracketFilter
  return out
}

function getDb(): { db: any, adapter: any } {
  try {
    const adapter = getDatabaseAdapter()
    return { db: adapter.db, adapter }
  }
  catch {
    const db = (globalThis as any).__autoApiDb
    if (!db) throw new Error('[nuxt-auto-api] Database not initialized — call initializeDatabase() in a server plugin')
    return { db, adapter: undefined }
  }
}

/** The part of a request context every entry point shares: database, caller, registry, query and runtime config. */
function baseContext(
  event: H3Event,
  operation: Operation,
  registry: Record<string, any>,
  db: { db: any, adapter: any },
  params: Record<string, string>,
): HandlerContext {
  const schema: Record<string, any> = {}
  for (const [name, config] of Object.entries(registry)) schema[name] = (config as any).schema
  const user = (event.context as any).user || null
  return {
    db: db.db,
    adapter: db.adapter,
    schema,
    fullSchema: db.db?._?.schema || schema,
    user,
    permissions: (event.context as any).permissions || user?.permissions || [],
    params,
    query: normalizeQuery(getQuery(event) as Record<string, any>),
    validated: {},
    event,
    runtimeConfig: useRuntimeConfig(),
    resource: '',
    operation,
    tenant: undefined,
    registry,
  }
}

/**
 * A context for a request that is not about one resource (`/api/permissions`, M2M discovery, standalone
 * `createEndpoint`): database, caller (context extenders ran), registry and runtime config — no resource. A
 * database that is not initialized yet leaves `db` undefined.
 */
export async function createCallerContext(event: H3Event, operation: Operation = 'get'): Promise<HandlerContext> {
  const { registry } = await import('#nuxt-auto-api-registry') as any
  let db: { db: any, adapter: any }
  try {
    db = getDb()
  }
  catch {
    db = { db: undefined, adapter: undefined }
  }
  const context = baseContext(event, operation, registry, db, { ...((event.context as any).params || {}) })
  for (const extender of getContextExtenders()) await extender(context)
  context.tenant = resolveTenant(context, getTenancyConfig(context))
  return context
}

/**
 * Build the request context for a generated (or `createEndpoint`) route: resolve the resource, the user
 * (context extenders), the tenant, and the effective authorization. Used by every entry point.
 */
export async function createContextFromRegistry(
  event: H3Event,
  operation: Operation,
  opts: { resource?: string } = {},
): Promise<{
  context: HandlerContext
  authorize: (ctx: HandlerContext) => Promise<void>
  validate: (ctx: HandlerContext, options?: { body?: boolean }) => Promise<void>
  runMiddleware: (stage: MiddlewareStage) => Promise<void>
  effectiveAuth: ResourceAuthConfig | undefined
}> {
  const { registry } = await import('#nuxt-auto-api-registry') as any
  const prefix = (useRuntimeConfig() as any).autoApi?.prefix || '/api'

  const resourceName = opts.resource ?? resourceFromPath(event, prefix)
  const resourceConfig = resourceName ? registry[resourceName] : undefined
  if (!resourceName || !resourceConfig) {
    throw createError({ statusCode: 404, message: `Resource "${resourceName ?? ''}" not found` })
  }

  const params: Record<string, string> = {}
  const id = getRouterParam(event, 'id')
  if (id !== undefined) params.id = id
  const relation = getRouterParam(event, 'relation')
  if (relation !== undefined) params.relation = relation

  const context = baseContext(event, operation, registry, getDb(), params)
  context.resource = resourceName
  context.resourceConfig = resourceConfig
  // Merged with the nuxt.config override (data only) — the single source for every gate in this request.
  context.effectiveAuth = getAuthConfig({ ...context, effectiveAuth: undefined })

  // Context extenders (better-auth, API tokens, …) may set user, permissions and tenant.
  for (const extender of getContextExtenders()) await extender(context)

  // Tenant AFTER the extenders, from server-side state only. A tenant-scoped resource without an active
  // tenant is refused outright (rows would be filtered to none anyway).
  const tenancy = getTenancyConfig(context)
  context.tenant = resolveTenant(context, tenancy)
  // By default (`enabled` unset) the row scope decides instead for a resource with its own `listFilter`, which may show
  // rows to a caller without one, and for a custom endpoint, which may not read tenant rows at all.
  const rowsDecide = tenancy?.enabled !== true && (!!context.effectiveAuth?.listFilter || !!opts.resource)
  if (!rowsDecide && !context.tenant && isTenantScoped(resourceName, resourceConfig.schema, tenancy)) {
    throw createError({ statusCode: context.user ? 403 : 401, message: context.user ? 'An active tenant is required' : 'Authentication required' })
  }

  const effectiveAuth = context.effectiveAuth
  const authorize = createAuthorizationMiddleware(effectiveAuth)
  const validate = createValidationMiddleware(() => schemasFor(context, resourceName, resourceConfig))

  const runMiddleware = async (stage: MiddlewareStage) => {
    for (const mw of getMiddlewareForStage(stage, resourceName, operation)) await mw.handler(context)
  }

  return { context, authorize, validate, runMiddleware, effectiveAuth }
}
