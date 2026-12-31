import type { MultiTenancyConfig, ResourceAuthConfig } from '../../types'
import { isTenantScoped } from './tenant'
import { getColumns } from './table'

const OWNER_COLUMNS = ['userId', 'user_id', 'ownerId', 'owner_id', 'customerId', 'customer_id']

/**
 * Resources whose rows belong to someone (an owner column) while nothing says who sees which row: no tenant scope, no
 * `listFilter`, no `objectLevel`. Everyone who passes `read` then reads everyone's rows. That can be meant (public
 * posts), so it's a question at startup in development, not a refusal; `read: true` and `listFilter: () => undefined`
 * answer it.
 */
export function openOwnedResources(registry: Record<string, { schema: any, authorization?: ResourceAuthConfig }>, tenancy: MultiTenancyConfig | undefined): Array<{ resource: string, column: string }> {
  const out: Array<{ resource: string, column: string }> = []
  for (const [resource, { schema, authorization }] of Object.entries(registry)) {
    const read = authorization?.permissions?.read
    if (!authorization || read === undefined || read === true || read === false) continue
    if (authorization.listFilter || authorization.objectLevel || isTenantScoped(resource, schema, tenancy)) continue
    const columns = getColumns(schema)
    const column = OWNER_COLUMNS.find(c => c in columns)
    if (column) out.push({ resource, column })
  }
  return out
}
