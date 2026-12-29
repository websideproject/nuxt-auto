import { existsSync } from 'node:fs'
import { join } from 'node:path'
import {
  defineNuxtModule,
  createResolver,
  addImportsDir,
  addTemplate,
  addTypeTemplate,
  addLayout,
  addRouteMiddleware,
  resolvePath,
} from '@nuxt/kit'
import type { AdminApiInfo, ModuleOptions } from './runtime/types'
import type { BuildTimeRegistry, ResourceRegistration } from '@websideproject/nuxt-auto-api'

export type { ModuleOptions }

export default defineNuxtModule<ModuleOptions>({
  meta: {
    name: 'nuxt-auto-admin',
    configKey: 'autoAdmin',
    compatibility: { nuxt: '>=4.0.0' },
  },
  defaults: {
    prefix: '/admin',
    branding: {
      title: 'Admin Panel',
    },
    features: {
      bulkActions: true,
      search: true,
      filters: true,
      export: true,
      import: false,
      auditLog: false,
    },
    permissions: {
      unauthorizedButtons: 'disable',
      unauthorizedSidebarItems: 'hide',
    },
  },
  async setup(options, nuxt) {
    const resolver = createResolver(import.meta.url)

    assertNoAccessFunctions(options)
    const middleware = options.middleware === undefined ? undefined : [options.middleware].flat()

    // Add tailwindcss support
    nuxt.options.css.unshift(resolver.resolve('./runtime/assets/css/main.css'))

    // The admin is an authenticated, client-driven app: render its routes on the client. Server-rendering them
    // hydrated per-user state (permissions, the resource registry, query results) that the client computes
    // differently — hydration mismatches on every page — and buys nothing (no SEO behind a login).
    // An app's own routeRules for these paths win.
    const prefix = (options.prefix || '/admin').replace(/\/+$/, '')
    nuxt.options.routeRules ||= {}
    for (const rule of [prefix, `${prefix}/**`]) {
      nuxt.options.routeRules[rule] = { ssr: false, ...nuxt.options.routeRules[rule] }
    }

    // Add runtime config
    // Assigned as a plain record: the generated runtime-config type is inferred from one app's values.
    const publicConfig: Record<string, unknown> = {
      prefix: options.prefix,
      branding: options.branding,
      features: options.features,
      permissions: options.permissions,
      customPages: options.customPages || [],
      ...(options.ui ? { ui: options.ui } : {}),
      ...(options.theme ? { theme: { primaryColor: options.theme.primaryColor, customCss: options.theme.customCss } } : {}),
      // Widgets are data; component paths are bundled through #nuxt-auto-admin-dashboard instead
      ...(options.dashboard?.widgets ? { dashboard: { widgets: options.dashboard.widgets.map(({ component: _c, ...w }) => w) } } : {}),
    }
    ;(nuxt.options.runtimeConfig.public as Record<string, unknown>).autoAdmin = publicConfig

    // Hook into autoApi:registerSchema to capture resource registrations.
    // Store the registry REFERENCE (not a snapshot) because other modules (e.g. the
    // app's base module) register their resources in later callbacks of the same hook.
    // The api module calls callHook('autoApi:registerSchema', registry) in its own
    // modules:done, which runs before this module's modules:done. By the time our
    // modules:done fires, all subscribers have populated the registry.
    let capturedRegistry: BuildTimeRegistry | null = null

    // `autoApi:registerSchema` is typed by nuxt-auto-api's NuxtHooks augmentation. In an app that applies; in this
    // workspace the admin resolves its own copy of @nuxt/schema, so the augmentation does not reach it — hence the
    // explicitly typed call.
    ;(nuxt.hook as (name: string, fn: (registry: BuildTimeRegistry) => void) => void)('autoApi:registerSchema', (registry) => {
      capturedRegistry = registry
    })

    // After modules are done, generate admin registry
    nuxt.hook('modules:done', async () => {
      // nuxt-auto-api's options are final by now (its inline plugins added their routes during its setup).
      const apiConfig = (nuxt.options.runtimeConfig as Record<string, any>).autoApi
      // Every admin page reads and writes through the TanStack composables nuxt-auto-api leaves out without it.
      if (apiConfig?.vueQuery === false) {
        throw new Error('[nuxt-auto-admin] The admin panel needs nuxt-auto-api\'s composables: remove `autoApi.vueQuery: false` (and install @tanstack/vue-query).')
      }
      publicConfig.api = adminApiInfo(apiConfig, (nuxt.options.runtimeConfig as Record<string, any>).autoApiPluginRoutes)

      const capturedResources = capturedRegistry?.getAll() ?? []

      if (capturedResources.length === 0) {
        console.warn('[nuxt-auto-admin] No resources found. Make sure nuxt-auto-api is installed and resources are registered.')
        return
      }

      console.log(`[nuxt-auto-admin] Found ${capturedResources.length} resources`)

      // Generate virtual module with introspected schemas
      const virtualModuleContent = generateAdminRegistry(capturedResources, options, apiConfig?.hiddenFields)

      addTemplate({
        filename: 'nuxt-auto-admin-registry.mjs',
        getContents: () => virtualModuleContent,
        write: true,
      })

      addTemplate({
        filename: 'nuxt-auto-admin-registry.d.ts',
        getContents: () => generateAdminRegistryTypes(capturedResources),
        write: true,
      })

      // Register virtual module alias
      nuxt.options.alias['#nuxt-auto-admin-registry'] = resolver.resolve(
        nuxt.options.buildDir,
        'nuxt-auto-admin-registry.mjs',
      )

      console.log('[nuxt-auto-admin] ✓ Generated admin registry')
    })

    // Route guard for admin pages: a resource page needs some permission on the resource, a custom page its
    // `permissions`. (A module's `*.global.ts` is not picked up by Nuxt on its own — it must be registered.)
    addRouteMiddleware({
      name: 'auto-admin-permissions',
      path: resolver.resolve('./runtime/middleware/permissions.global'),
      global: true,
    })

    // Custom actions: their handlers are functions, so they live in an app file that is bundled with the admin —
    // `admin.actions.ts` (or `autoAdmin.actions`) — and reach the pages through this template.
    const actionsFile = await findActionsFile(options.actions, nuxt.options.srcDir)
    addTemplate({
      filename: 'nuxt-auto-admin-actions.mjs',
      getContents: () => actionsFile ? `export { default } from ${JSON.stringify(actionsFile)}\n` : 'export default {}\n',
      write: true,
    })
    addTypeTemplate({
      filename: 'types/nuxt-auto-admin-actions.d.ts',
      getContents: () => `declare module '#nuxt-auto-admin-actions' {\n  const actions: import(${JSON.stringify(resolver.resolve('./runtime/types'))}).AdminActions\n  export default actions\n}\n`,
    })
    nuxt.options.alias['#nuxt-auto-admin-actions'] = join(nuxt.options.buildDir, 'nuxt-auto-admin-actions.mjs')
    if (actionsFile) nuxt.options.watch.push(actionsFile)

    // Field rules (`condition`, `validation`) are functions too: `admin.fields.ts` (or `autoAdmin.fields`).
    const fieldsFile = await findAppFile(options.fields, nuxt.options.srcDir, 'admin.fields', 'fields')
    addTemplate({
      filename: 'nuxt-auto-admin-fields.mjs',
      getContents: () => fieldsFile ? `export { default } from ${JSON.stringify(fieldsFile)}\n` : 'export default {}\n',
      write: true,
    })
    addTypeTemplate({
      filename: 'types/nuxt-auto-admin-fields.d.ts',
      getContents: () => `declare module '#nuxt-auto-admin-fields' {\n  const fields: import(${JSON.stringify(resolver.resolve('./runtime/types'))}).AdminFieldRules\n  export default fields\n}\n`,
    })
    nuxt.options.alias['#nuxt-auto-admin-fields'] = join(nuxt.options.buildDir, 'nuxt-auto-admin-fields.mjs')
    if (fieldsFile) nuxt.options.watch.push(fieldsFile)
    // Dashboard components (`dashboard.component`, custom widgets' `component`): bundled with the admin
    const dashboardComponent = options.dashboard?.component ? await resolveAppComponent(options.dashboard.component, 'dashboard.component') : null
    const widgetComponents: Record<number, string> = {}
    for (const [i, widget] of (options.dashboard?.widgets ?? []).entries()) {
      if (widget.type === 'custom' && widget.component) widgetComponents[i] = await resolveAppComponent(widget.component, `dashboard.widgets[${i}].component`)
    }
    addTemplate({
      filename: 'nuxt-auto-admin-dashboard.mjs',
      getContents: () => dashboardModule(dashboardComponent, widgetComponents),
      write: true,
    })
    addTypeTemplate({
      filename: 'types/nuxt-auto-admin-dashboard.d.ts',
      getContents: () => `declare module '#nuxt-auto-admin-dashboard' {\n  import type { Component } from 'vue'\n  export const dashboardComponent: Component | null\n  export const widgetComponents: Record<number, Component>\n}\n`,
    })
    nuxt.options.alias['#nuxt-auto-admin-dashboard'] = join(nuxt.options.buildDir, 'nuxt-auto-admin-dashboard.mjs')

    // Add composables
    addImportsDir(resolver.resolve('./runtime/composables'))

    // Register admin layout
    addLayout({
      src: resolver.resolve('./runtime/layouts/admin.vue'),
      filename: 'admin.vue',
    })

    // Auto-register components (no prefix for easier usage)
    nuxt.hook('components:dirs', (dirs) => {
      dirs.push({
        path: resolver.resolve('./runtime/components'),
        pathPrefix: false,
      })
    })

    // Register admin pages (order matters - more specific routes first)
    nuxt.hook('pages:extend', (pages) => {
      const adminPrefix = options.prefix || '/admin'

      // `autoAdmin.middleware` runs on every admin page (the app's own named middleware, e.g. 'auth').
      // `theme.darkMode` forces the admin pages into dark (true) or light (false) mode — @nuxtjs/color-mode's page meta
      const colorMode = typeof options.theme?.darkMode === 'boolean' ? (options.theme.darkMode ? 'dark' : 'light') : undefined
      const meta = { layout: 'admin', ...(middleware ? { middleware } : {}), ...(colorMode ? { colorMode } : {}) }
      const adminPages = [
        {
          name: 'admin',
          path: adminPrefix,
          file: resolver.resolve('./runtime/pages/admin/index.vue'),
          meta,
        },
        {
          name: 'admin-resource-create',
          path: `${adminPrefix}/:resource/new`,
          file: resolver.resolve('./runtime/pages/admin/[resource]/new.vue'),
          meta,
        },
        {
          name: 'admin-resource-edit',
          path: `${adminPrefix}/:resource/:id/edit`,
          file: resolver.resolve('./runtime/pages/admin/[resource]/[id]/edit.vue'),
          meta,
        },
        {
          name: 'admin-resource-detail',
          path: `${adminPrefix}/:resource/:id`,
          file: resolver.resolve('./runtime/pages/admin/[resource]/[id].vue'),
          meta,
        },
        {
          name: 'admin-resource-list',
          path: `${adminPrefix}/:resource`,
          file: resolver.resolve('./runtime/pages/admin/[resource]/index.vue'),
          meta,
        },
      ]

      pages.push(...adminPages)

      console.log(`[nuxt-auto-admin] ✓ Registered ${adminPages.length} admin pages`)
    })

    // (The deprecated POST /api/admin/m2m/sync route was removed: it wrote arbitrary junction rows into any
    // registered table with no authentication. M2M writes go through nuxt-auto-api's authorized
    // /api/{resource}/:id/relations/:relation routes.)

    console.log('[nuxt-auto-admin] ✓ Module setup complete')
  },
})

/**
 * Functions in module options cannot reach the running app (runtime config is JSON). `access` and a custom page's
 * `canAccess` used to be dropped silently, leaving pages their author believed were guarded open to everyone.
 */
export function assertNoAccessFunctions(options: ModuleOptions): void {
  if (typeof (options as { access?: unknown }).access === 'function') {
    throw new TypeError('[nuxt-auto-admin] `autoAdmin.access` was never applied — a function in nuxt.config cannot reach the running app. Guard the admin with a named route middleware: `autoAdmin.middleware: \'auth\'`.')
  }
  for (const [name, config] of Object.entries(options.resources ?? {})) {
    if ((config as { actions?: unknown } | undefined)?.actions !== undefined) {
      throw new TypeError(`[nuxt-auto-admin] resources.${name}.actions: custom actions cannot be configured in nuxt.config — their handlers are functions, which cannot reach the running app. Define them in \`app/admin.actions.ts\`: \`export default defineAdminActions({ ${name}: { … } })\`.`)
    }
  }
  for (const page of options.customPages ?? []) {
    if (typeof (page as { canAccess?: unknown }).canAccess === 'function') {
      throw new TypeError(`[nuxt-auto-admin] customPages "${page.name}": \`canAccess\` was never applied — a function in nuxt.config cannot reach the running app. Use \`permissions: ['<resource>:<action>']\`, or a route middleware on the page itself.`)
    }
  }
}

/** A dashboard component path from nuxt.config, resolved like an import (`~/`, aliases). */
async function resolveAppComponent(path: string, option: string): Promise<string> {
  const file = await resolvePath(path, { extensions: ['.vue', '.ts', '.js'] })
  if (!existsSync(file)) throw new Error(`[nuxt-auto-admin] autoAdmin.${option}: ${path} not found`)
  return file
}

/** The module that hands the dashboard its components (lazy-loaded). */
export function dashboardModule(component: string | null, widgets: Record<number, string>): string {
  const lazy = (file: string) => `defineAsyncComponent(() => import(${JSON.stringify(file)}))`
  return [
    `import { defineAsyncComponent } from 'vue'`,
    `export const dashboardComponent = ${component ? lazy(component) : 'null'}`,
    `export const widgetComponents = {${Object.entries(widgets).map(([i, f]) => ` ${i}: ${lazy(f)}`).join(',')} }`,
    '',
  ].join('\n')
}

/**
 * The app file that defines custom actions: `autoAdmin.actions` (resolved like an import — `~/`, aliases), else
 * `admin.actions.{ts,js,mjs}` in the source directory when it exists. `null` = no custom actions.
 */
export async function findActionsFile(option: string | undefined, srcDir: string): Promise<string | null> {
  return findAppFile(option, srcDir, 'admin.actions', 'actions')
}

/**
 * An app file the admin bundles: the `autoAdmin.<optionName>` path (resolved like an import), else
 * `<basename>.{ts,js,mjs}` in the source directory when it exists. `null` = none.
 */
export async function findAppFile(option: string | undefined, srcDir: string, basename: string, optionName: string): Promise<string | null> {
  if (option) {
    const file = await resolvePath(option, { extensions: ['.ts', '.js', '.mjs'] })
    if (!existsSync(file)) throw new Error(`[nuxt-auto-admin] autoAdmin.${optionName}: ${option} not found`)
    return file
  }
  for (const ext of ['ts', 'js', 'mjs']) {
    const file = join(srcDir, `${basename}.${ext}`)
    if (existsSync(file)) return file
  }
  return null
}

/**
 * What nuxt-auto-api offers the admin UI, read from its options at build time: the page and batch limits, and the
 * routes its plugins add (`createExportPlugin`, `createAuditLogPlugin`). The UI uses a plugin's route only when the
 * app registered the plugin — otherwise the request would fall through to `GET /api/{resource}/:id`.
 */
export function adminApiInfo(apiConfig: Record<string, any> | undefined, pluginRoutes: Record<string, any> | undefined): AdminApiInfo {
  const exportRoute = pluginRoutes?.export
  return {
    maxLimit: apiConfig?.pagination?.maxLimit ?? 100,
    bulk: apiConfig?.bulk?.enabled !== false,
    maxBatchSize: apiConfig?.bulk?.maxBatchSize ?? 100,
    export: exportRoute
      ? { formats: exportRoute.formats ?? ['csv', 'json'], maxRows: exportRoute.maxRows ?? 10000, ...(exportRoute.resources ? { resources: exportRoute.resources } : {}) }
      : null,
    auditLog: !!pluginRoutes?.auditLog,
  }
}

type BuildTimeResource = ResourceRegistration

interface BuildTimeResourceConfig {
  displayName?: string
  singularName?: string
  icon?: string
  listFields?: string[]
  formFields?: unknown
  hiddenFields?: string[]
  readonlyFields?: string[]
  group?: string
  order?: number
  disabled?: boolean
  type?: string
  [key: string]: unknown
}

/**
 * Generate admin registry virtual module (exported for tests)
 */
export function generateAdminRegistry(resources: BuildTimeResource[], options: ModuleOptions, apiHidden?: { global?: string[], resources?: Record<string, string[]> }): string {
  const imports: string[] = []
  const registryEntries: string[] = []
  const schemaMapEntries: string[] = []

  // Build a map of all resource names for foreign key resolution
  const resourceNames = resources
    .filter(r => !(options.resources?.[r.name]?.disabled))
    .map(r => r.name)

  resources.forEach((resource, index) => {
    const resourceConfig = (options.resources?.[resource.name] || {}) as BuildTimeResourceConfig

    // Skip disabled resources
    if (resourceConfig.disabled) {
      return
    }

    const varName = `resource${index}`

    // Import schema for introspection
    const schemaImport = resource.schema as Record<string, unknown> & { __modulePath?: string, __exportName?: string }
    if (schemaImport.__modulePath) {
      const exportName = schemaImport.__exportName || resource.name
      const modulePath = ensureExtension(schemaImport.__modulePath)
      imports.push(`import { ${exportName} as ${varName}Schema } from '${modulePath}'`)
      schemaMapEntries.push(`  '${resource.name}': ${varName}Schema`)
    }

    // Build resource schema entry
    // The API never returns (nor lets a query reference) its hidden fields: the admin hides them too, so it
    // does not offer a filter the API would refuse with a 400.
    const hiddenFields = [...new Set([
      ...(resourceConfig.hiddenFields ?? []),
      ...(resource.hiddenFields ?? []),
      ...(apiHidden?.global ?? []),
      ...(apiHidden?.resources?.[resource.name] ?? []),
    ])]
    const schemaEntry = buildResourceSchemaEntry(resource, { ...resourceConfig, hiddenFields }, varName, resourceNames)
    registryEntries.push(schemaEntry)
  })

  return `${imports.join('\n')}

// Map of resource names to their Drizzle table objects (for FK resolution via col.references)
const schemaMap = {
${schemaMapEntries.join(',\n')}
}

// Utility functions needed for schema introspection
function formatFieldLabel(fieldName) {
  return fieldName
    .replace(/_/g, ' ')
    .replace(/([A-Z])/g, ' $1')
    .replace(/\\b\\w/g, (char) => char.toUpperCase())
    .trim()
}

function mapColumnTypeToWidget(column) {
  const { name, type, dataType, enumValues, foreignKey } = column

  if (foreignKey) return 'RelationSelect'
  if (enumValues && enumValues.length > 0) return 'SelectInput'
  if (name.toLowerCase().includes('password')) return 'PasswordInput'

  const lowerType = (type || dataType || '').toLowerCase()

  if (lowerType.includes('boolean') || (lowerType.includes('integer') && name.startsWith('is'))) {
    return 'CheckboxInput'
  }

  if (
    lowerType.includes('integer') ||
    lowerType.includes('number') ||
    lowerType.includes('decimal') ||
    lowerType.includes('float') ||
    lowerType.includes('real') ||
    lowerType.includes('numeric')
  ) {
    return 'NumberInput'
  }

  if (
    lowerType.includes('timestamp') ||
    lowerType.includes('datetime') ||
    lowerType.includes('date') ||
    name.toLowerCase().endsWith('at') ||
    name.toLowerCase().endsWith('date')
  ) {
    return 'DateTimePicker'
  }

  if (
    lowerType === 'text' ||
    name.toLowerCase().includes('description') ||
    name.toLowerCase().includes('content') ||
    name.toLowerCase().includes('body') ||
    name.toLowerCase().includes('bio') ||
    name.toLowerCase().includes('notes')
  ) {
    return 'TextareaInput'
  }

  if (lowerType.includes('json')) return 'JsonEditor'

  return 'TextInput'
}

const config = ${JSON.stringify(options, null, 2)}

export const registry = {
${registryEntries.join(',\n')}
}

export function getResource(name) {
  return registry[name]
}

export function getAllResources() {
  return Object.values(registry)
}

export function getResourcesByGroup() {
  const grouped = {}
  Object.values(registry).forEach(resource => {
    const group = resource.group || 'Default'
    if (!grouped[group]) {
      grouped[group] = []
    }
    grouped[group].push(resource)
  })
  return grouped
}

export const resourceNames = [${resources.map(r => `'${r.name}'`).join(', ')}]
export const adminConfig = config
`
}

/**
 * Build resource schema entry with introspection
 */
function buildResourceSchemaEntry(
  resource: BuildTimeResource,
  config: BuildTimeResourceConfig,
  varName: string,
  allResourceNames: string[],
): string {
  const displayName = config.displayName || formatResourceName(resource.name)
  const singularName = config.singularName || singularize(displayName)
  const icon = config.icon || 'i-heroicons-table-cells'

  // Generate code that will execute at runtime to introspect the schema
  return `  '${resource.name}': (() => {
    // Introspect schema columns
    const schema = ${varName}Schema
    const columns = []
    const availableResources = ${JSON.stringify(allResourceNames)}

    const columnsSymbol = Symbol.for('drizzle:Columns')
    const schemaColumns = schema[columnsSymbol]

    if (schemaColumns) {
      for (const [name, col] of Object.entries(schemaColumns)) {
        const metadata = {
          name,
          type: col.columnType || 'unknown',
          dataType: col.dataType,
          isPrimaryKey: col.primary || false,
          isAutoIncrement: col.hasDefault && col.default === 'auto_increment',
          isNullable: !col.notNull,
          isUnique: col.isUnique || false,
          // Sanitize defaultValue - exclude SQL objects that can't be serialized
          defaultValue: (col.default && typeof col.default === 'object' && 'queryChunks' in col.default)
            ? undefined
            : col.default,
          enumValues: col.enumValues || undefined,
        }

        // Check for foreign key - use smarter detection
        if (name.endsWith('Id')) {
          // Try to find the referenced resource
          const baseName = name.slice(0, -2) // userId -> user

          // Try different variations to find the actual resource
          let targetResource = null

          // 1. Use Drizzle col.references() — compare referenced table by identity against schemaMap
          if (col.references) {
            try {
              const referencedCol = col.references()
              if (referencedCol && referencedCol.table) {
                for (const [resourceName, resourceSchema] of Object.entries(schemaMap)) {
                  if (resourceSchema === referencedCol.table) {
                    targetResource = resourceName
                    break
                  }
                }
              }
            } catch (_) {}
          }

          // 2. Try to match against registered resources
          if (!targetResource) {
            // Try plural form (user -> users)
            const pluralForm = baseName + 's'
            if (availableResources.includes(pluralForm)) {
              targetResource = pluralForm
            }
            // Try exact match
            else if (availableResources.includes(baseName)) {
              targetResource = baseName
            }
            // Try common irregular plurals
            else if (baseName.endsWith('y')) {
              const iesForm = baseName.slice(0, -1) + 'ies'
              if (availableResources.includes(iesForm)) {
                targetResource = iesForm
              }
            }

            // 3. Suffix match for prefixed resource names (e.g. 'project' -> 'sampleProjects')
            if (!targetResource) {
              const lower = baseName.toLowerCase()
              targetResource = availableResources.find(r => {
                const rl = r.toLowerCase()
                return rl.endsWith(lower + 's') || rl.endsWith(lower + 'es') || rl.endsWith(lower)
              }) || null
            }
          }

          // Only add foreign key if we found a matching resource
          if (targetResource) {
            metadata.foreignKey = {
              table: targetResource,
              column: 'id',
            }
          }
        }

        columns.push(metadata)
      }
    }

    // Find primary key
    const pk = columns.find(col => col.isPrimaryKey)
    const primaryKey = pk ? pk.name : 'id'

    // Auto-generate list fields
    let listFields = ${config.listFields ? JSON.stringify(config.listFields) : 'null'}
    if (!listFields) {
      listFields = [primaryKey]

      // Add title/name field (most likely display field)
      const titleField = columns.find(col =>
        !col.isPrimaryKey &&
        (col.name === 'title' || col.name === 'name' || col.name === 'displayName')
      )
      if (titleField) listFields.push(titleField.name)

      // Add content/description field (shorter text fields)
      const contentField = columns.find(col =>
        !col.isPrimaryKey &&
        !listFields.includes(col.name) &&
        (col.name === 'content' || col.name === 'description' || col.name === 'summary') &&
        (col.type?.includes('varchar') || col.dataType?.includes('varchar'))
      )
      if (contentField) listFields.push(contentField.name)

      // Add boolean status fields
      const statusFields = columns.filter(col =>
        !listFields.includes(col.name) &&
        (col.name === 'published' || col.name === 'isActive' || col.name === 'status' || col.name === 'state')
      ).map(col => col.name)
      listFields.push(...statusFields.slice(0, 1))

      // Add foreign key reference fields (userId, categoryId, etc)
      const refFields = columns.filter(col =>
        !listFields.includes(col.name) &&
        col.foreignKey &&
        col.name !== 'organizationId' // Skip multi-tenancy field
      ).map(col => col.name).slice(0, 1)
      listFields.push(...refFields)

      // Add publishedAt or createdAt (but not both updatedAt and createdAt)
      const publishedAt = columns.find(col => col.name === 'publishedAt')
      if (publishedAt) {
        listFields.push('publishedAt')
      } else {
        const createdAt = columns.find(col => col.name === 'createdAt')
        if (createdAt) listFields.push('createdAt')
      }

      // Limit to 6 columns for readability
      listFields = listFields.slice(0, 6)
    }

    // Auto-generate form fields. Hidden fields are hidden from every view, forms included; read-only fields are
    // shown and left out of the request.
    const hiddenFields = ${JSON.stringify(config.hiddenFields || [])}
    const readonlyFields = ${JSON.stringify(config.readonlyFields || [])}
    const generateFormFields = (mode) => {
      const fields = []

      for (const col of columns) {
        // Skip certain fields
        if (col.isPrimaryKey) continue
        if (col.name === 'createdAt' || col.name === 'updatedAt') continue
        if (col.name === 'deletedAt') continue
        if (hiddenFields.includes(col.name)) continue

        const field = {
          name: col.name,
          label: formatFieldLabel(col.name),
          widget: mapColumnTypeToWidget(col),
          required: !col.isNullable && !col.defaultValue,
          readonly: readonlyFields.includes(col.name) || (mode === 'edit' && col.name.endsWith('Id') && col.name !== 'userId'),
        }

        // Add widget options
        if (col.enumValues) {
          field.options = {
            enumValues: col.enumValues,
          }
        }

        if (col.foreignKey) {
          field.options = {
            resource: col.foreignKey.table,
            displayField: 'name',
          }
        }

        if (field.widget === 'DateTimePicker') {
          const lowerType = (col.type || col.dataType || '').toLowerCase()
          const isDatetime = lowerType.includes('timestamp') || lowerType.includes('datetime') || col.name.toLowerCase().endsWith('at')
          field.options = { ...field.options, showTime: isDatetime }
        }

        fields.push(field)
      }

      return fields
    }

    // Configured fields replace the generated ones per mode: \`edit\` falls back to \`create\`, and a mode with
    // nothing configured gets the generated fields. readonlyFields apply to configured fields too.
    const configuredFields = ${config.formFields ? JSON.stringify(config.formFields) : 'null'} || {}
    const withReadonly = fields => fields.map(f => readonlyFields.includes(f.name) ? { ...f, readonly: true } : f)
    const formFields = {
      create: configuredFields.create ? withReadonly(configuredFields.create) : generateFormFields('create'),
      edit: configuredFields.edit ? withReadonly(configuredFields.edit)
        : configuredFields.create ? withReadonly(configuredFields.create)
        : generateFormFields('edit'),
    }

    return {
      name: '${resource.name}',
      displayName: ${JSON.stringify(displayName)},
      singularName: ${JSON.stringify(singularName)},
      icon: '${icon}',
      columns,
      primaryKey,
      listFields,
      formFields,
      hiddenFields,
      readonlyFields,
      group: ${config.group ? `'${config.group}'` : 'undefined'},
      order: ${config.order || 0},
      disabled: false,
      type: ${config.type ? `'${config.type}'` : '\'resource\''},
    }
  })()`
}

/**
 * Format resource name for display
 */
/**
 * "Articles" → "Article", "Categories" → "Category", "API Keys" → "API Key", "Addresses" → "Address". English
 * only and rule-based: set `singularName` on the resource for anything else.
 */
export function singularize(name: string): string {
  if (/ies$/i.test(name)) return name.replace(/ies$/i, 'y')
  if (/(?:ss|x|z|ch|sh)es$/i.test(name)) return name.replace(/es$/i, '')
  if (/(?:us|ss|is)$/i.test(name)) return name // Status, Address, Analysis: already one
  if (/s$/i.test(name)) return name.slice(0, -1)
  return name
}

function formatResourceName(name: string): string {
  return name
    .replace(/([A-Z])/g, ' $1')
    .replace(/^./, str => str.toUpperCase())
    .trim()
}

/**
 * Ensure module path has extension
 */
function ensureExtension(path: string): string {
  if (path.endsWith('.ts') || path.endsWith('.js') || path.endsWith('.mjs')) {
    return path
  }
  return `${path}.ts`
}

/**
 * Generate TypeScript types for admin registry
 */
function generateAdminRegistryTypes(resources: BuildTimeResource[]): string {
  const resourceTypes = resources.map(r => `'${r.name}'`).join(' | ')

  return `import type { ResourceSchema, AdminRegistry } from './runtime/types'

export declare const registry: Record<${resourceTypes}, ResourceSchema>

export declare function getResource(name: ${resourceTypes}): ResourceSchema | undefined

export declare function getAllResources(): ResourceSchema[]

export declare function getResourcesByGroup(): Record<string, ResourceSchema[]>

export declare const resourceNames: Array<${resourceTypes}>

export declare const adminConfig: any
`
}
