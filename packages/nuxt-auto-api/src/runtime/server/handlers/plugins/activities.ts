import { defineEventHandler } from 'h3'
import { useRuntimeConfig } from '#nuxt-auto-api-nitro'
import { logFeed } from './logFeed'

/** GET /api/activities — createActivityFeedPlugin. See logFeed. */
export default defineEventHandler(event => logFeed(event, (useRuntimeConfig(event) as any).autoApiPluginRoutes?.activityFeed?.table))
