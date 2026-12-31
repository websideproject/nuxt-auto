import { randomUUID } from 'node:crypto'
import { mkdir, unlink, writeFile } from 'node:fs/promises'
import { resolve, sep } from 'node:path'
import { createError, defineEventHandler, getRouterParam, readMultipartFormData } from 'h3'
import { useRuntimeConfig } from '#nuxt-auto-api-nitro'
import { authorizedContext, routeResource } from '../../utils/pluginRoutes'
import { findAuthorizedRow } from '../../utils/rowAccess'
import { assertWritableFields, filterReadableFields } from '../../utils/fieldPermissions'
import { filterHiddenFields } from '../../utils/filterHiddenFields'
import { updateReturning } from '../../utils/returning'
import { serializeResponse } from '../../utils/serializeResponse'
import { primaryKeyName } from '../../utils/table'

interface UploadConfig { field: string, maxSize?: string, accept?: string[], path?: string }

function parseSize(size: string): number {
  const match = size.match(/^(\d+)(kb|mb|gb)$/i)
  if (!match) return 5 * 1024 * 1024
  return Number.parseInt(match[1]!) * ({ kb: 1024, mb: 1024 ** 2, gb: 1024 ** 3 } as Record<string, number>)[match[2]!.toLowerCase()]!
}

function matchesMime(type: string, patterns: string[]): boolean {
  return patterns.some(p => p === '*' || p === '*/*' || (p.endsWith('/*') ? type.startsWith(p.slice(0, -1)) : type === p))
}

/** Files a browser runs as a page or script when it opens them from the app's own address. */
const ACTIVE: Record<string, string[]> = {
  'text/html': ['html', 'htm', 'shtml'],
  'application/xhtml+xml': ['xhtml', 'xht'],
  'image/svg+xml': ['svg', 'svgz'],
  'text/xml': ['xml', 'xsl', 'xslt'],
  'text/javascript': ['js', 'mjs', 'cjs'],
}

/**
 * The extension a file is stored with: its own, unless a browser would run it. The type and the name both come from the
 * client, so `accept: ['image/*']` alone lets a page through as `photo.html`. Such a file is stored as `.bin`;
 * list its exact type (`image/svg+xml`) in `accept` to keep the extension.
 */
export function storedExtension(filename: string, accept?: string[]): string {
  const ext = /\.([a-z0-9]{1,10})$/i.exec(filename)?.[1]?.toLowerCase() ?? 'bin'
  const active = Object.entries(ACTIVE).find(([, exts]) => exts.includes(ext))
  return active && !accept?.includes(active[0]) ? 'bin' : ext
}

/** The type a blob store serves the file with: the client's, unless a browser would run it and `accept` doesn't list it. */
export function storedType(declared: string | undefined, ext: string, accept?: string[]): string {
  const type = declared?.split(';')[0]!.trim().toLowerCase()
  if (!type || ext === 'bin') return 'application/octet-stream'
  return /html|xml|script/.test(type) && !accept?.includes(type) ? 'application/octet-stream' : type
}

/**
 * NuxtHub's blob store (`hub:blob`, NuxtHub 0.10+), or undefined. `#nuxt-auto-api-blob` re-exports it only when the
 * plugin is configured with `storage: 'nuxthub-blob'` (see fileUploadPlugin), so apps without NuxtHub never import
 * it. Never through `#imports`: that pulls Nitro's whole auto-import module into this route and breaks the server.
 */
async function nuxtHubBlob(): Promise<{ put: (name: string, data: unknown, opts: Record<string, unknown>) => Promise<{ pathname?: string, url?: string }> } | undefined> {
  try {
    return (await import('#nuxt-auto-api-blob' as string)).blob
  }
  catch {
    return undefined
  }
}

/**
 * POST / DELETE /api/{resource}/:id/upload — createFileUploadPlugin.
 *
 * Writing a file is an update of the record: the caller needs `update` on the resource, the row must be
 * visible to them (tenant, listFilter, objectLevel) and they must be allowed to write the file column. Stored
 * names are server-generated; deleting only ever removes a file inside the upload directory.
 */
export default defineEventHandler(async (event) => {
  const cfg = (useRuntimeConfig(event) as any).autoApiPluginRoutes?.fileUpload ?? {}
  const resource = routeResource(event)
  const upload: UploadConfig | undefined = cfg.resources?.[resource]
  if (!upload) throw createError({ statusCode: 404, message: `Uploads are not enabled for ${resource}` })

  const context = await authorizedContext(event, resource, 'update')
  const existing = await findAuthorizedRow(context, resource, getRouterParam(event, 'id')!)
  await assertWritableFields({ [upload.field]: null }, context)
  const table = context.schema[resource]
  const id = existing[primaryKeyName(table)]

  const storagePath = String(upload.path || resource).replace(/[^\w-]/g, '_')
  const root = resolve(process.cwd(), cfg.localDir || 'server/uploads')
  const urlPrefix = `/uploads/${storagePath}/`

  let url: string | null = null
  if (event.method === 'DELETE') {
    const current = existing[upload.field]
    if (cfg.storage === 'local' && typeof current === 'string' && current.startsWith(urlPrefix)) {
      const file = resolve(root, current.slice('/uploads/'.length))
      if (file.startsWith(root + sep)) await unlink(file).catch(() => {})
    }
  }
  else {
    const file = (await readMultipartFormData(event))?.find(part => part.filename && part.data)
    if (!file) throw createError({ statusCode: 400, message: 'No file uploaded' })
    if (file.data.length > parseSize(upload.maxSize || '5mb')) {
      throw createError({ statusCode: 413, message: `File too large. Max: ${upload.maxSize || '5mb'}` })
    }
    if (upload.accept && !matchesMime(file.type || '', upload.accept)) {
      throw createError({ statusCode: 415, message: `File type not accepted. Allowed: ${upload.accept.join(', ')}` })
    }
    const ext = storedExtension(file.filename!, upload.accept)
    const name = `${randomUUID()}.${ext}`

    if (cfg.storage === 'local') {
      const dir = resolve(root, storagePath)
      await mkdir(dir, { recursive: true })
      await writeFile(resolve(dir, name), file.data)
      url = `${urlPrefix}${name}`
    }
    else {
      const store = await nuxtHubBlob()
      if (!store) throw createError({ statusCode: 500, message: 'Blob storage not available: install NuxtHub (0.10 or later) with blob enabled' })
      const blob = await store.put(name, file.data, { prefix: storagePath, contentType: storedType(file.type, ext, upload.accept) })
      url = blob.pathname || blob.url || null
    }
  }

  const updated = await updateReturning(context.db, table, id, { [upload.field]: url })
  const out = await filterReadableFields(filterHiddenFields(updated, context), context)
  return { data: serializeResponse(out) }
})
