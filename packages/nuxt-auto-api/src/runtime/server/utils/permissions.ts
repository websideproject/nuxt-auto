import { and, eq } from 'drizzle-orm'
import { createError } from 'h3'
import { resolveObjectPermission } from '../middleware/resolveObjectPermission'
import { getAuthConfig } from './authConfig'
import { coerceId, primaryKeyColumn } from './table'
import { getSoftDeleteColumn } from './softDelete'
import { listFilterOf, rowInTenant } from './tenant'
import { rowScope } from './rowAccess'
import { holdsPermission } from './permissionPatterns'
import type {
  ResourceAuthConfig,
  HandlerContext,
  PermissionCheckResult,
  PermissionValue,
} from '../../types'

/**
 * The permission keys auto-api evaluates. `restore`, `purge`, `viewDeleted` and `aggregate` fall back to a
 * base operation when not declared (see `resolvePermission`).
 */
export type PermissionOperation = 'read' | 'create' | 'update' | 'delete' | 'restore' | 'purge' | 'viewDeleted' | 'aggregate'

/**
 * The permission value that governs `operation` on a resource.
 *
 *  - `restore`     → `permissions.restore` → `softDelete.restore` → `update`
 *  - `purge`       → `permissions.purge`   → `softDelete.purge`   → `delete`
 *  - `viewDeleted` → `permissions.viewDeleted` → `softDelete.viewDeleted` → the restore permission
 *  - `aggregate`   → `permissions.aggregate` → `read`
 *
 * `undefined` means nothing was declared — which is a denial.
 */
export function resolvePermission(auth: ResourceAuthConfig | undefined, operation: PermissionOperation): PermissionValue | undefined {
  const p = auth?.permissions as Record<string, any> | undefined
  const sd = auth?.softDelete as Record<string, any> | undefined
  switch (operation) {
    case 'restore': return p?.restore ?? sd?.restore ?? p?.update
    case 'purge': return p?.purge ?? sd?.purge ?? p?.delete
    case 'viewDeleted': return p?.viewDeleted ?? sd?.viewDeleted ?? resolvePermission(auth, 'restore')
    case 'aggregate': return p?.aggregate ?? p?.read
    default: return p?.[operation]
  }
}

/**
 * The rule `createEndpoint({ scope })` is authorized by. A scope with a colon names the whole permission
 * (`workspace:settings`). Otherwise it's a capability of the resource: the rule its `permissions` declare for that word
 * (`read`, `create`, `update`, `delete`, or its own, like `publish`). An undeclared CRUD word is `undefined`, a denial,
 * as on the generated routes; any other undeclared word asks for the string `<resource>:<word>`.
 */
export function scopeRule(scope: string, auth: ResourceAuthConfig | undefined, resource?: string): PermissionValue | undefined {
  if (scope.includes(':')) return scope
  const declared = resolvePermission(auth, scope as PermissionOperation)
  if (declared !== undefined) return declared
  return ['read', 'create', 'update', 'delete'].includes(scope) ? undefined : `${resource}:${scope}`
}

/**
 * Evaluate one permission value. **Deny by default:** a value that was never declared is `false`.
 *
 *  - `true` / `false`  → allow / deny everyone (`false` is absolute — not even `*` passes it)
 *  - `'perm'` / `[...]` → the caller holds that permission / any of them
 *  - `(ctx) => boolean` → the function decides
 *  - `{ ... }`          → a registered permission evaluator decides (fails closed when none does)
 *
 * A caller holding the `*` permission (a super-admin) passes every value except an explicit `false` —
 * including operations a resource never declared. A held pattern — `posts:*` (everything on a resource) or
 * `*:read` (one capability everywhere) — covers the strings it matches. Field-level gates pass
 * `{ wildcard: false }`: neither `*` nor a held pattern applies there, so a field declared
 * `read: () => false` is hidden from everyone.
 */
export async function evaluatePermission(
  permission: PermissionValue | undefined | null,
  context: HandlerContext,
  opts: { wildcard?: boolean } = {},
): Promise<boolean> {
  if (permission === false) return false
  if (permission === true) return true

  const held = context.permissions || []
  if (opts.wildcard !== false && held.includes('*')) return true
  if (permission === undefined || permission === null) return false

  if (typeof permission === 'function') return !!(await permission(context))
  const holds = (p: string) => opts.wildcard === false ? held.includes(p) : holdsPermission(held, p)
  if (typeof permission === 'string') return holds(permission)
  if (Array.isArray(permission)) return permission.some(p => holds(p))
  if (typeof permission === 'object') return await resolveObjectPermission(permission as Record<string, any>, context)
  return false
}

/** Whether the caller may perform `operation` under `authConfig`. */
export async function checkPermission(
  operation: PermissionOperation,
  authConfig: ResourceAuthConfig | undefined,
  context: HandlerContext,
): Promise<boolean> {
  return evaluatePermission(resolvePermission(authConfig, operation), context)
}

/**
 * Throw 401 (anonymous) or 403 (signed in) unless the caller may perform `operation`.
 */
export async function assertPermission(
  operation: PermissionOperation,
  authConfig: ResourceAuthConfig | undefined,
  context: HandlerContext,
  label: string = context.resource,
): Promise<void> {
  if (await checkPermission(operation, authConfig, context)) return
  throw createError({
    statusCode: context.user ? 403 : 401,
    message: context.user
      ? `Forbidden: you don't have permission to ${operation === 'read' ? 'read' : operation} ${label}`
      : 'Authentication required',
  })
}

/**
 * Field-level permission. A field with no rule for `operation` is unrestricted — the operation-level gate
 * already decided whether the caller may touch the resource at all. Declared rules ignore the `*` wildcard.
 */
export async function checkFieldPermission(
  field: string,
  operation: 'read' | 'write',
  authConfig: ResourceAuthConfig | undefined,
  context: HandlerContext,
): Promise<boolean> {
  const rule = authConfig?.fields?.[field]?.[operation]
  if (rule === undefined) return true
  return evaluatePermission(rule, context, { wildcard: false })
}

/** What the caller may do on a resource — the same evaluator the request pipeline enforces with. */
export async function getResourcePermissions(
  authConfig: ResourceAuthConfig | undefined,
  context: HandlerContext,
): Promise<PermissionCheckResult> {
  // Restore, purge and the trash exist only on a soft-deletable table (they fall back to `update` / `delete`,
  // which would otherwise report them as allowed on a table that has no trash at all).
  const table = context.schema?.[context.resource]
  const softDeletable = !table || !!getSoftDeleteColumn(table)
  const result: PermissionCheckResult = {
    canCreate: await checkPermission('create', authConfig, context),
    canRead: await checkPermission('read', authConfig, context),
    canUpdate: await checkPermission('update', authConfig, context),
    canDelete: await checkPermission('delete', authConfig, context),
    canRestore: softDeletable && await checkPermission('restore', authConfig, context),
    canPurge: softDeletable && await checkPermission('purge', authConfig, context),
    canViewDeleted: softDeletable && await checkPermission('viewDeleted', authConfig, context),
  }

  if (authConfig?.fields) {
    result.fields = {}
    for (const fieldName of Object.keys(authConfig.fields)) {
      result.fields[fieldName] = {
        canRead: await checkFieldPermission(fieldName, 'read', authConfig, context),
        canWrite: await checkFieldPermission(fieldName, 'write', authConfig, context),
      }
    }
  }
  return result
}

/** Whether an existing row is one the caller may touch, in the trash or not. A `listFilter` is SQL, so it is asked in SQL. */
async function inScope(context: HandlerContext, resource: string, table: any, record: any, id: string | number): Promise<boolean> {
  if (!listFilterOf(context, resource)) return rowInTenant(context, resource, table, record)
  const pk = primaryKeyColumn(table)
  const rows = await context.db.select({ id: pk }).from(table)
    .where(and(eq(pk, coerceId(table, id, resource)), rowScope(context, resource, table, { softDeleted: 'include' }))).limit(1)
  return rows.length > 0
}

/**
 * Assert that the caller may perform `operation` on `resource` (any registered resource, not only the one
 * the request is for). With `recordId`, that row must also be visible to the caller (tenant and `listFilter`, 404) and pass
 * the resource's `objectLevel` check (403). A `recordId` with no row passes: check what you restore or create yourself.
 *
 * For custom endpoints that act on a resource outside the generated routes (e.g. restoring a revision).
 */
export async function assertResourcePermission(
  resource: string,
  operation: PermissionOperation,
  context: HandlerContext,
  opts: { recordId?: string | number } = {},
): Promise<void> {
  if (!context.registry) {
    try {
      const { registry } = await (import('#nuxt-auto-api-registry' as string) as any)
      context = { ...context, registry }
    }
    catch {
      // No registry (isolated unit test): no declaration → denied below.
    }
  }

  const authConfig = getAuthConfig(context, resource)
  await assertPermission(operation, authConfig, context, resource)

  if (opts.recordId === undefined) return
  const table = context.schema?.[resource] ?? context.registry?.[resource]?.schema
  if (!table || !context.db) return
  const pk = primaryKeyColumn(table)
  const [record] = await context.db.select().from(table).where(eq(pk, coerceId(table, opts.recordId, resource))).limit(1)
  // No such row: the caller decides (restoring a deleted record has none).
  if (!record) return
  // A row outside the caller's (tenant, listFilter) gets the same answer as on the generated routes: it isn't there.
  if (!(await inScope(context, resource, table, record, opts.recordId))) {
    throw createError({ statusCode: 404, message: `${resource} with id ${opts.recordId} not found` })
  }
  if (authConfig?.objectLevel && !(await authConfig.objectLevel(record, { ...context, resource }))) {
    throw createError({ statusCode: 403, message: 'Forbidden: insufficient object-level permission' })
  }
}
