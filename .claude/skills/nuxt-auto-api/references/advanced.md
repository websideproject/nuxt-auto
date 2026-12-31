# Advanced: Aggregations, Permissions, Multi-Tenancy, Custom Endpoints

## `useAutoApiAggregate<T>` — SQL Aggregations

```ts
const { data, isLoading } = useAutoApiAggregate<AggregateResponse>(
  'orders',
  aggregateOptions,    // MaybeRef<AggregateOptions>
  queryOptions?
)
```

### `AggregateOptions`

```ts
interface AggregateOptions {
  aggregate: string | string[]       // 'count', 'count(field)', 'sum(field)', 'avg(field)', 'min(field)', 'max(field)'
  groupBy?: string | string[]       // columns, or date buckets '<field>:hour|day|week|month|year' → group key '<field>_<bucket>'
  having?: Record<string, any>       // on aggregate ALIASES: { count: { $gt: 5 } }
  filter?: Record<string, any>       // WHERE before aggregation (readable columns only)
}
```

Aliases: `count`, `count_<field>`, `<fn>_<field>` (e.g. `sum_amount`). Response: `{ data: Array<{ group?: {…}, …aliases }>, meta: { total } }`.

### Examples

```ts
useAutoApiAggregate('posts', { aggregate: 'count' })
// → { data: [{ count: 142 }] }

useAutoApiAggregate('orders', { aggregate: 'sum(amount)', groupBy: 'status' })
// → { data: [{ group: { status: 'paid' }, sum_amount: 48200 }, { group: { status: 'pending' }, sum_amount: 3100 }] }

useAutoApiAggregate('orders', {
  aggregate: ['count', 'sum(amount)', 'avg(amount)'],
  groupBy: ['createdAt:month', 'region'],   // group: { createdAt_month: '2024-01', region }; buckets sorted ascending
  having: { count: { $gt: 5 } },
  filter: { status: 'completed' },
})
```

Rules: gated by `permissions.aggregate` (falls back to `read`); rows are scoped like the list (tenant, `listFilter`,
soft delete); unknown/hidden fields and malformed expressions are a 400.

Cache key: `['autoapi', resourceName, 'aggregate', aggregateOptions]`

---

## `usePermissions` — Per-resource permissions

```ts
const {
  permissions,     // Ref<PermissionCheckResult | undefined>
  canCreate, canRead, canUpdate, canDelete,   // Ref<boolean>
  isLoading,
  error,
} = usePermissions('posts', { individual?: boolean })
```

By default uses `GET /api/permissions` (all resources, cached as `['permissions', 'all']`). `individual: true` uses `GET /api/posts/permissions`.

```ts
interface PermissionCheckResult {
  canCreate: boolean
  canRead: boolean
  canUpdate: boolean
  canDelete: boolean
  canRestore?: boolean
  canPurge?: boolean
  canViewDeleted?: boolean
  fields?: { [field: string]: { canRead: boolean, canWrite: boolean } }
}
```

These are for UI (hide buttons); the server still decides every request.

## `useAllPermissions`

```ts
const { data } = useAllPermissions()
// data.value = { user, permissions: { posts: { canCreate, … }, comments: { … } } }
```

---

## Multi-Tenancy

```ts
// nuxt.config.ts
autoApi: {
  multiTenancy: {
    // On without this block. enabled: true = a listFilter can only narrow; false = off
    tenantIdField: 'organizationId',   // column on scoped tables (default)
    userTenantField: 'organizationId', // property of ctx.user holding the active tenant (default: tenantIdField)
    scopedResources: '*',              // or ['posts', 'tasks']
    excludedResources: ['plans'],      // global tables that happen to have the column
  },
}
```

The tenant is resolved **on the server only**, first match wins:

1. `ctx.tenant` set by a context extender (`addContextExtender` from `@websideproject/nuxt-auto-api/plugins`)
2. `event.context.tenantId` set by your server middleware
3. `ctx.user[userTenantField]` — the better-auth plugin maps `session.activeOrganizationId` there

No header or query parameter is ever read. `getTenantId`, `allowCrossTenantAccess` and `requireTenant` were removed and fail the build.

`listFilter` returning `undefined` = the caller's own tenant, never all. A condition on the tenant column replaces the scope (shared rows).

When scoped:
- every route (list, get, update, delete, restore, bulk, aggregate, `?include=`, both M2M sides) filters to the tenant; other tenants' rows are **404**
- create stamps the tenant column; the column is stripped from every body (can't move rows)
- a body can't point at another tenant's row (`.references()` or a `one()` relation) → 400. In `createEndpoint`, check ids from the body yourself: `findAuthorizedRow`
- **fails closed**: no tenant → 403 (401 anonymous) "An active tenant is required"

Cross-tenant staff:

```ts
addContextExtender((ctx) => {
  if (ctx.user?.roles?.includes('superadmin'))
    ctx.tenant = { id: ctx.user.organizationId ?? '', field: 'organizationId', canAccessAllTenants: true }
})
```

---

## Custom Endpoints

`createEndpoint()` (auto-imported; also `@websideproject/nuxt-auto-api/utils`):

```ts
// server/api/posts/export.get.ts
import { z } from 'zod'
import { posts } from '~~/server/database/schema'

export default createEndpoint({
  resource: 'posts',
  operation: 'list',       // gate = the resource's `read` permission (undeclared → denied)
  query: z.object({ format: z.enum(['csv', 'json']).default('json') }),
  handler: async (ctx) => {
    // The gate does NOT scope rows — apply the same row rules as the list:
    const rows = await ctx.db.select().from(posts).where(rowScope(ctx, 'posts', posts))
    // The result is filtered for you (hidden + unreadable fields), like the generated routes
    return ctx.queryParams.format === 'csv' ? toCsv(await filterReadableFields(filterHiddenFields(rows, ctx), ctx)) : rows
  },
})
```

- Resource-bound: auth + plugin middleware + the permission check + validation, then your handler.
- **`scope` is the permission** (person and API token), so there's no permission code in the handler: `read`/`create`/`update`/`delete` = the resource's rule; another word = `permissions[word]` if declared, else the held `<resource>:<word>`; a string with a colon = that permission, whatever the resource. Without it the operation decides, from the HTTP method. Prefer it to `skipAuthorization` + hand-written checks. Every route file needs a method suffix (`x.post.ts`), since a file without one answers every method.
- **`row: 'id'`** loads the row the route names as `ctx.row` (missing/hidden 404, `objectLevel` 403), after the permission check. `objectLevel` can read `ctx.endpointScope` to judge by the endpoint's permission.
- **`refusal`** words the 403 a signed-in person gets (permission check and `authorize`); a rule's own thrown error keeps its message.
- `skipAuthorization` is for endpoints with no permission at all: public ones, webhooks checked by signature.
- **`requireUser: true`** answers 401 to an anonymous caller before the handler: with `skipAuthorization` it is the "any signed-in caller, own rows" endpoint, with no `if (!ctx.user)` in the handler. It adds to the permission check, never replaces it.
- A unique-constraint violation thrown by the handler is a **409** naming the field, as on the generated routes.
- `endpointName`: `authorization.custom[name].permissions` decides the ops it declares; undeclared ops fall back to `scope`, then the resource gate.
- Standalone (no `resource`) and `getAutoApiContext(event)`: caller resolved, **nothing authorized** but a whole-permission `scope` (`'reports:export'`; a bare word throws at startup) — otherwise gate it yourself.
- Handlers return the payload; `responseFormat: 'auto'` (default) wraps it in `{ data }`. Never hand-wrap.
- Resource-bound responses ARE filtered: hidden fields (anywhere in the payload) + `fields[x].read`-denied fields (on the returned row/rows) are removed — `filterResponse: false` opts out, `filterResponse: true` opts a standalone endpoint in. A Response/stream/Blob (`responseFormat: 'raw'`) is sent as is. Filter by hand only what you turn into non-JSON yourself (CSV above).
- `ctx.params` holds every route segment (`ctx.params.slug` in `[slug].get.ts`), plus `id` / `relation`.
- A `pre-execute` `context.shortCircuit` (cache plugin hit) skips the handler; `post-execute` sees `context.result`.

### Row access helpers

| Helper | Use |
|---|---|
| `findAuthorizedRow(ctx, resource, id, { softDeleted? })` | One row; invisible → 404, objectLevel fails → 403 |
| `findAuthorizedRows(ctx, resource, ids)` | Visible subset of ids |
| `rowScope(ctx, resource, table, { softDeleted? })` | SQL condition (tenant + listFilter + soft delete) |
| `passesObjectLevel(ctx, resource, row)` | Run objectLevel |
| `assertResourcePermission(resource, op, ctx, { recordId? })` | 401/403 for any registered resource |
| `protectedFieldsFor(ctx, resource, table, 'create'\|'update')` + `stripProtectedFields` | Drop server-owned columns from input |
| `tenantWriteField(ctx, resource, table)` | Tenant column to stamp on writes |
| `insertReturning` / `updateReturning` | Rows back on every dialect (MySQL has no RETURNING) |

### Object-level auth before the handler

```ts
export default createEndpoint({
  resource: 'webhooks',
  endpointName: 'secret',
  row: 'id',                                    // 404/403 thrown for you
  authorize: ctx => ctx.row.userId === ctx.user?.id,
  handler: async ctx => ({ secret: ctx.row.secretHint }),
})
```

### `EndpointOptions`

```ts
interface EndpointOptions<TBody, TQuery, TResponse> {
  resource?: string
  operation?: HandlerContext['operation']
  endpointName?: string
  scope?: string                // the permission it's authorized by: person and token
  row?: string                  // route param naming a row: ctx.row, 404/403 like GET /:id
  refusal?: string              // what a refused signed-in person is told
  body?: ZodSchema
  query?: ZodSchema
  skipAuthorization?: boolean   // no permission check (a scope still binds a token) — you still scope rows
  requireUser?: boolean         // 401 for an anonymous caller, before the body is read
  skipValidation?: boolean      // query validation only — a body is never checked against the table; use `body`
  authorize?: (ctx, event) => boolean | Promise<boolean>
  handler: (ctx, event) => Promise<TResponse> | TResponse
  transform?: (data, ctx) => any
  responseFormat?: 'auto' | 'raw'
}
```
