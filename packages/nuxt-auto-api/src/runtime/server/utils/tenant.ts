import { SQL, eq, is, sql } from 'drizzle-orm'
import type { HandlerContext, MultiTenancyConfig } from '../../types'
import { getAuthConfig } from './authConfig'
import { hasColumn } from './table'

/** The multi-tenancy config for this request (from `autoApi.multiTenancy`). */
export function getTenancyConfig(context: HandlerContext): MultiTenancyConfig | undefined {
  return (context.runtimeConfig as any)?.autoApi?.multiTenancy
}

/** Column (property key) that holds the tenant id on scoped tables. */
export function tenantField(config: MultiTenancyConfig | undefined): string {
  return config?.tenantIdField || 'organizationId'
}

/** Tenancy is on unless the app turns it off (`enabled: false`). */
export function tenancyOn(config: MultiTenancyConfig | undefined): boolean {
  return config?.enabled !== false
}

/**
 * Whether `resource` is tenant-scoped: multi-tenancy is not turned off, the resource is not excluded, it is
 * listed in `scopedResources` (or that is `'*'`, the default), and its table actually has the tenant column.
 */
export function isTenantScoped(resource: string, table: any, config: MultiTenancyConfig | undefined): boolean {
  if (!tenancyOn(config)) return false
  if (config?.excludedResources?.includes(resource)) return false
  if (!hasColumn(table, tenantField(config))) return false
  if (Array.isArray(config?.scopedResources)) return config!.scopedResources.includes(resource)
  return true
}

/** The resource's `listFilter`, this request's own (`context.listFilter`) first. */
export function listFilterOf(context: HandlerContext, resource: string): ((table: any, ctx: HandlerContext) => any) | undefined {
  return (resource === context.resource && context.listFilter) || getAuthConfig(context, resource)?.listFilter
}

/** Whether a SQL condition compares `column` (anywhere inside it, subqueries' own columns aside). */
function mentions(condition: unknown, column: unknown): boolean {
  if (condition === column) return true
  if (Array.isArray(condition)) return condition.some(c => mentions(c, column))
  return is(condition, SQL) && condition.queryChunks.some(c => mentions(c, column))
}

/**
 * Whether the resource's own `listFilter` decides about tenants instead of the default scope: only when the app
 * left `multiTenancy.enabled` unset, no tenant was set explicitly, and the condition names the tenant column. One
 * that doesn't (`published = true`), or no condition, was not written with tenants in mind: the scope stays on.
 */
export function filterDecidesTenant(context: HandlerContext, table: any, condition: SQL | undefined): boolean {
  const config = getTenancyConfig(context)
  if (!condition || config?.enabled === true || (context.tenant && !context.tenant.implied)) return false
  const column = table?.[tenantField(config)]
  return !!column && mentions(condition, column)
}

/**
 * The tenant of the request, from server-side state only — never from a header or query parameter:
 *
 *  1. `context.tenant` already set by a context extender (custom resolution, cross-tenant admins)
 *  2. `event.context.tenantId`, set by the app's own server middleware
 *  3. `ctx.user[userTenantField]` (default: the tenant column name, i.e. `user.organizationId`)
 */
export function resolveTenant(context: HandlerContext, config: MultiTenancyConfig | undefined): HandlerContext['tenant'] {
  if (context.tenant) return context.tenant
  if (!tenancyOn(config)) return undefined

  const fromEvent = (context.event?.context as any)?.tenantId
  const fromUser = (context.user as any)?.[config?.userTenantField || tenantField(config)]
  const id = fromEvent ?? fromUser
  if (id === undefined || id === null || id === '') return undefined
  return { id, field: tenantField(config), canAccessAllTenants: false, ...(config?.enabled ? {} : { implied: true }) }
}

const NO_ROWS = sql`1 = 0`

const scopedByDefault = (context: HandlerContext, resource: string, table: any) => isTenantScoped(resource, table, getTenancyConfig(context))

/**
 * A tenant an extender set (an organization API token) scopes every table that has its column. With `enabled: true`
 * the app has said which resources are scoped, and an excluded one stays out.
 */
const explicitTenant = (context: HandlerContext) => !!context.tenant && !context.tenant.implied && getTenancyConfig(context)?.enabled !== true

/**
 * The tenant condition every row of `resource` must satisfy for this caller, or `undefined` when the
 * resource is not tenant-scoped. A scoped resource with no active tenant matches **no rows** — tenancy
 * fails closed.
 *
 * `listFilter`'s condition, when the caller has evaluated it, replaces the default scope (`filterDecidesTenant`).
 *
 * A tenant set by an extender while `multiTenancy` is off (e.g. an organization API token) still scopes
 * every table that has its column.
 */
export function tenantCondition(context: HandlerContext, resource: string, table: any, filter?: SQL): SQL | undefined {
  if (filterDecidesTenant(context, table, filter)) return undefined
  const config = getTenancyConfig(context)
  const tenant = context.tenant

  if (tenancyOn(config) && scopedByDefault(context, resource, table)) {
    if (!tenant) return NO_ROWS
  }
  else if (!explicitTenant(context)) return undefined
  if (!tenant || tenant.canAccessAllTenants) return undefined
  if (!hasColumn(table, tenant.field)) return undefined
  return eq(table[tenant.field], tenant.id)
}

/** JS twin of `tenantCondition`, for rows that were already loaded (e.g. through `?include=`). */
export function rowInTenant(context: HandlerContext, resource: string, table: any, row: any, filter?: SQL): boolean {
  if (filterDecidesTenant(context, table, filter)) return true
  const config = getTenancyConfig(context)
  const tenant = context.tenant

  if (tenancyOn(config) && scopedByDefault(context, resource, table)) {
    if (!tenant) return false
  }
  else if (!explicitTenant(context)) return true
  if (!tenant || tenant.canAccessAllTenants) return true
  if (!hasColumn(table, tenant.field)) return true
  return row?.[tenant.field] != null && String(row[tenant.field]) === String(tenant.id)
}

/** The tenant column this resource must have stamped on writes, if any. */
export function tenantWriteField(context: HandlerContext, resource: string, table: any): string | undefined {
  const tenant = context.tenant
  const config = getTenancyConfig(context)
  if (!tenant) return undefined
  if (!isTenantScoped(resource, table, config) && !explicitTenant(context)) return undefined
  return hasColumn(table, tenant.field) ? tenant.field : undefined
}
