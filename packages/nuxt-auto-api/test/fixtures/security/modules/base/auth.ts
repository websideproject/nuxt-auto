import { eq } from 'drizzle-orm'

export const usersAuth = { permissions: { read: 'users:read' } }
// read + update only; create / delete are simply not declared.
export const postsAuth = { permissions: { read: true, update: 'posts:update' } }
export const labelsAuth = { permissions: { read: 'labels:read' } }
export const apiKeysAuth = { permissions: { create: true, read: true, update: true } }
// Both ways a filter gets tenants wrong: "admins see everything", and a condition that says nothing about tenants.
export const invoicesAuth = {
  permissions: { read: (ctx: any) => !!ctx.user, create: (ctx: any) => !!ctx.user, update: (ctx: any) => !!ctx.user },
  listFilter: (t: any, ctx: any) => ctx.permissions.includes('*') ? undefined : eq(t.published, true),
}
// Row visibility through listFilter only (no objectLevel) — must also apply to GET/PATCH/DELETE by id.
export const docsAuth = {
  permissions: { read: true, update: true },
  listFilter: (t: any) => eq(t.published, true),
}
