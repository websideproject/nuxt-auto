import { useRuntimeConfig } from '#nuxt-auto-api-nitro'
import {
  addMiddleware,
  addContextExtender,
  addResourceHook,
  addGlobalHook,
  registerPermissionEvaluator,
  markInitialized,
  setNitroApp,
} from './pluginRegistry'
import type { AutoApiPlugin, PluginRuntimeContext } from '../../types/plugin'
import { openOwnedResources } from '../utils/openRows'
import { createAuditStampPlugin } from '../../plugins/auditStampPlugin'

// Verbose tracing (plugins' `ctx.logger.info` / `.debug` too) is opt-in: set NUXT_AUTO_API_DEBUG=1. By default only genuine
// errors are logged — a build-only plugin (buildSetup, no runtimeSetup) being skipped at runtime
// is normal, not a warning worth printing on every boot.
const DEBUG = !!process.env.NUXT_AUTO_API_DEBUG
function debug(...args: any[]) {
  if (DEBUG) console.debug('[nuxt-auto-api:initPlugins]', ...args)
}

/**
 * The registered plugins plus the built-in ones that are on by default: the audit-stamp plugin (fills
 * `createdBy` / `updatedBy`) unless `autoApi.auditStamps` is `false` or the app registers it itself.
 */
export function withDefaultPlugins(plugins: AutoApiPlugin[], config: { auditStamps?: boolean } | undefined): AutoApiPlugin[] {
  if (config?.auditStamps === false || plugins.some(p => p?.name === 'audit-stamp')) return plugins
  return [createAuditStampPlugin(), ...plugins]
}

async function warnAboutOpenRows() {
  try {
    const { registry } = await import('#nuxt-auto-api-registry' as string)
    for (const { resource, column } of openOwnedResources(registry, (useRuntimeConfig().autoApi as any)?.multiTenancy)) {
      console.warn(`[nuxt-auto-api] Everyone who may read "${resource}" reads every row, whoever's ${column} it has. Limit it with a listFilter, or say it's meant with \`listFilter: () => undefined\`.`)
    }
  }
  catch {
    // No resources registered.
  }
}

// A plain function: what both Nitro versions' define helpers return.
export default async (nitroApp: any) => {
  debug('Nitro plugin starting…')
  // For code outside Nitro's bundle (registry-loaded hooks and authorization files): `getNitroApp()`.
  setNitroApp(nitroApp)

  if (DEBUG || process.env.NODE_ENV === 'development') await warnAboutOpenRows()

  // Import plugins from virtual module (generated at build time)
  let plugins: any[] = []
  let mod: any = {}
  try {
    mod = await import('#nuxt-auto-api-plugins' as string)
    debug('Virtual module imported, keys:', Object.keys(mod))
    debug('mod.plugins isArray:', Array.isArray(mod.plugins), 'length:', mod.plugins?.length)
    plugins = mod.plugins || []
  }
  catch (err) {
    console.error('[nuxt-auto-api:initPlugins] Failed to import virtual module #nuxt-auto-api-plugins:', err)
    markInitialized()
    return
  }

  const runtimeConfig = useRuntimeConfig()
  plugins = withDefaultPlugins(plugins, runtimeConfig.autoApi as { auditStamps?: boolean } | undefined)

  if (plugins.length === 0) {
    debug('No plugins found, marking initialized')
    markInitialized()
    return
  }

  debug(`Found ${plugins.length} plugin(s):`, plugins.map((p: any) => p?.name || '<unnamed>'))

  // A plugin loaded from a plugins file reaches the server as code: its build phase (where a plugin registers
  // routes, e.g. export or file upload) never ran. Say so instead of serving a 404 for its routes.
  for (const plugin of Array.isArray(mod.filePlugins) ? mod.filePlugins : []) {
    if (plugin?.buildSetup) {
      console.warn(`[nuxt-auto-api] Plugin "${plugin.name}" is registered from a plugins file, so its build-time setup does not run and the routes it adds are not registered. List it inline in nuxt.config (autoApi.plugins) instead.`)
    }
  }

  for (const plugin of plugins) {
    if (!plugin) {
      debug('Skipping null/undefined plugin entry')
      continue
    }
    // Build-only plugins (buildSetup, no runtimeSetup — e.g. platform-export, which registers its
    // endpoint at build time) have nothing to do at runtime. Skip quietly.
    if (!plugin.runtimeSetup) {
      debug(`Plugin "${plugin.name}" has no runtimeSetup, skipping`)
      continue
    }

    debug(`Initializing plugin "${plugin.name}"…`)

    const runtimeContext: PluginRuntimeContext = {
      addMiddleware,
      addHook: addResourceHook,
      addGlobalHook,
      extendContext: addContextExtender,
      registerPermissionEvaluator,
      runtimeConfig,
      logger: {
        info: (...args: any[]) => debug(`[plugin:${plugin.name}]`, ...args),
        warn: (...args: any[]) => console.warn(`[nuxt-auto-api:plugin:${plugin.name}]`, ...args),
        error: (...args: any[]) => console.error(`[nuxt-auto-api:plugin:${plugin.name}]`, ...args),
        debug: (...args: any[]) => debug(`[plugin:${plugin.name}]`, ...args),
      },
    }

    try {
      await plugin.runtimeSetup(runtimeContext)
      debug(`Plugin "${plugin.name}" initialized successfully`)
    }
    catch (error) {
      console.error(`[nuxt-auto-api:initPlugins] Failed to initialize plugin "${plugin.name}":`, error)
    }
  }

  markInitialized()
  debug('All plugins processed, marked initialized')
}
