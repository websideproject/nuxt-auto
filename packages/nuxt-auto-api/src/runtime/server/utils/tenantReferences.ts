import { and, eq } from 'drizzle-orm'
import { createError } from 'h3'
import type { HandlerContext } from '../../types'
import { fkColKey, safeTableName, tableForeignKeys } from './softDeleteCascade'
import { filterDecidesTenant, getTenancyConfig, isTenantScoped, listFilterOf, tenantCondition } from './tenant'
import { contextFor } from './rowAccess'

/** `one()` relations as foreign keys: what the schema says a column points at, also with no constraint in the database. */
function relationKeys(context: HandlerContext, table: any): Array<{ columns: any[], foreignTable: any, foreignColumns: any[] }> {
  const relational: Record<string, any> = context.db?._?.schema ?? {}
  const name = safeTableName(table)
  const own = Object.values(relational).find(t => t?.dbName === name)
  return Object.values((own?.relations ?? {}) as Record<string, any>)
    .filter(r => r?.config?.fields?.length === 1 && r.config.references?.length === 1 && r.referencedTable)
    .map(r => ({ columns: r.config.fields, foreignTable: r.referencedTable, foreignColumns: r.config.references }))
}

/**
 * A write may only point at rows of the caller's own tenant. For every foreign key of `table` set in `data`
 * (`.references()` or a `one()` relation) whose target is a tenant-scoped resource, the referenced row must be in the
 * caller's tenant — a task cannot be filed under another organization's project. A row of another tenant gets the same answer as a row that does not exist
 * (existence is not disclosed). Unscoped targets (a `users` table excluded from tenancy, an `organizations` table)
 * and callers who may access every tenant are not checked.
 *
 * Runs on what the caller sent — before hooks, which write on the server's behalf.
 */
export async function assertReferencesInTenant(context: HandlerContext, table: any, data: Record<string, any>): Promise<void> {
  const schema: Record<string, any> = context.schema ?? {}
  const errors: Array<{ path: string[], message: string }> = []

  for (const fk of [...tableForeignKeys(table), ...relationKeys(context, table)]) {
    if (fk.columns.length !== 1 || !fk.foreignColumns?.[0]) continue
    const key = fkColKey(table, fk.columns[0])
    const value = data[key]
    if (value === undefined || value === null || errors.some(e => e.path[0] === key)) continue

    const targetName = safeTableName(fk.foreignTable)
    const resource = Object.keys(schema).find(r => schema[r] === fk.foreignTable || safeTableName(schema[r]) === targetName)
    if (!resource) continue
    const target = schema[resource]
    // The default scope, or the target's own condition on the tenant column when that replaces it.
    const filter = isTenantScoped(resource, target, getTenancyConfig(context)) && !context.tenant?.canAccessAllTenants
      ? listFilterOf(context, resource)?.(target, contextFor(context, resource)) || undefined
      : undefined
    const condition = filterDecidesTenant(context, target, filter) ? filter : tenantCondition(context, resource, target)
    if (!condition) continue

    const column = target[fkColKey(fk.foreignTable, fk.foreignColumns[0])] ?? fk.foreignColumns[0]
    const [row] = await context.db.select({ found: column }).from(target).where(and(eq(column, value), condition)).limit(1)
    if (!row) errors.push({ path: [key], message: `${resource} ${value} not found` })
  }

  if (errors.length) {
    throw createError({ statusCode: 400, message: errors.map(e => `${e.path[0]}: ${e.message}`).join('; '), data: { errors } })
  }
}
