import { createError } from 'h3'
import { drizzle } from 'drizzle-orm/d1'
import { initializeDatabase } from './index'

/**
 * A Nitro plugin that initializes the database from a Cloudflare D1 binding.
 *
 * The binding is looked up when the database is asked for, from the environment Nitro (v2 and v3) sets before it hands
 * over a request, a cron run or a queue batch. So scheduled tasks have a database too, and it doesn't matter that Nitro
 * runs its plugins before the bindings exist. A new binding object gives a new database.
 *
 * @example
 * ```ts
 * // server/plugins/database.ts
 * import * as schema from '../database/schema'
 *
 * export default initializeDatabaseFromBinding('DB', { schema })
 * ```
 */
export function initializeDatabaseFromBinding(binding = 'DB', options: { schema?: Record<string, unknown> } = {}): (nitroApp: any) => void {
  // A plain plugin function (what defineNitroPlugin returns), so the database module never imports Nitro's runtime:
  // `@websideproject/nuxt-auto-api/rules` reaches it and must load in plain Node.
  return (nitroApp) => {
    // Pages prerendered at build time have no bindings, and most need no database.
    if (import.meta.prerender) return
    let current: unknown
    let adapter: ReturnType<typeof initializeDatabase> | undefined
    const bind = (d1: any) => {
      if (d1 !== current || !adapter) {
        adapter = initializeDatabase(drizzle(d1, { schema: options.schema }), 'd1')
        current = d1
      }
      return adapter
    }
    ;(globalThis as any).__autoApiDbFromBinding = () => {
      const d1 = (globalThis as any).__env__?.[binding] ?? current
      return d1 ? bind(d1) : undefined
    }
    // In `nuxt dev` the bindings are only on the request. It also names a missing binding.
    nitroApp.hooks.hook('request', (event: any) => {
      const d1 = event.context?.cloudflare?.env?.[binding] ?? event.req?.runtime?.cloudflare?.env?.[binding] ?? (globalThis as any).__env__?.[binding]
      if (!d1) throw createError({ statusCode: 500, message: `D1 binding "${binding}" not found` })
      bind(d1)
    })
  }
}
