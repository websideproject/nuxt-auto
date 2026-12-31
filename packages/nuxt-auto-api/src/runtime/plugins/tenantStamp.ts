import type { HandlerContext } from '../types'

/** The caller's tenant for a row a plugin writes (a log line), when its table has the tenant column: without it nobody in the tenant could read it. */
export function tenantStamp(context: HandlerContext, table: any): Record<string, unknown> {
  const tenant = context.tenant
  return tenant?.id != null && tenant.id !== '' && table && tenant.field in table ? { [tenant.field]: tenant.id } : {}
}
