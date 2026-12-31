import { createHash, randomBytes } from 'node:crypto'
import { createError, getHeader, readBody } from 'h3'
import { eq } from 'drizzle-orm'
import { pluginFromFactory } from '../types/plugin'
import type { AutoApiPlugin } from '../types/plugin'
import { addProtectedFields } from '../server/plugins/pluginRegistry'
import { patternCovers } from '../server/utils/permissionPatterns'
import { getSoftDeleteColumn } from '../server/utils/softDelete'
import type { AuthUser, HandlerContext } from '../types'

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface ApiTokenResourceConfig {
  /** Column that stores the hashed secret. @default 'key' */
  secretField?: string
  /**
   * Column for a display hint of the issued token (`sk_...a1b2`: its prefix and last 4 characters), written on
   * create and rotate. Reads show the secret column as this hint. Without it they show only the prefix (`sk_...`):
   * the stored value is a hash, and none of its characters belong to the token the user was given.
   */
  hintField?: string
  /** Foreign key linking to the user who owns this token. @default { field: 'userId', resource: 'users' } */
  userRelation?: {
    /** FK column name on the token table. @default 'userId' */
    field?: string
    /**
     * User resource name, or the export name of a table in the schema passed to `drizzle()` — the user table
     * usually is not a registered resource (that would expose CRUD routes for it). @default 'users'
     */
    resource?: string
  }
  /** Column for organization/team scoping (team tokens). */
  orgField?: string
  /** JSON array column for scopes (e.g. `["articles:read"]`). */
  scopeField?: string
  /** Timestamp column for token expiry. */
  expiresField?: string
  /** Timestamp column auto-updated on each auth. */
  lastUsedField?: string
  /** Whether tokens from this table can authenticate requests. @default true */
  authEnabled?: boolean
}

export interface ApiTokenPluginOptions {
  /** Token tables and their config. */
  resources: Record<string, ApiTokenResourceConfig>

  /** Authentication header configuration. */
  auth?: {
    /** Enable Bearer token auth. @default true */
    enabled?: boolean
    /** HTTP header to read. @default 'Authorization' */
    header?: string
    /** Header value prefix. @default 'Bearer' */
    prefix?: string
    /** Prefix prepended to generated tokens (e.g. `'sk_'`). */
    tokenPrefix?: string
  }

  /** Hash algorithm. @default 'sha256' */
  hashAlgorithm?: 'sha256' | 'sha512'
  /** Random bytes in generated tokens. @default 32 */
  tokenLength?: number

  /** In-memory token cache config. */
  cache?: {
    /** @default true */
    enabled?: boolean
    /** Time-to-live in ms. @default 300_000 (5 min) */
    ttlMs?: number
    /** Max cached entries. @default 1000 */
    maxEntries?: number
  }

  /** Debounce window for `lastUsedAt` writes. @default 60_000 (1 min) */
  lastUsedDebounceMs?: number
  /**
   * Map a DB user row to `AuthUser`. The matched token row comes second, so a token pinned to an organization
   * can put it on the user the way a session would.
   */
  mapUser?: (dbRow: any, tokenRow: any) => AuthUser
  /**
   * The token owner's permission strings. Receives their user row, the token row and the request context, with
   * `context.user` and the token's tenant already set, and may be async: where roles live in the database (an
   * organization's custom roles), read them here through `context.db`. Runs on every request, a cached token's
   * too, so a changed role counts at once; the rows it receives may be up to the cache's TTL old.
   *
   * The result is then narrowed by the token's scopes (`narrowByScopes`): a token never holds a permission its
   * person lacks, and holds only what its scopes cover.
   */
  getPermissions?: (dbRow: any, tokenRow: any, context: HandlerContext) => string[] | Promise<string[]>
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function hashToken(raw: string, algorithm: string): string {
  return createHash(algorithm).update(raw).digest('hex')
}

function generateRawToken(prefix: string, length: number): string {
  return prefix + randomBytes(length).toString('hex')
}

/** `sk_...a1b2` — the prefix and the last 4 characters of a raw token, safe to store and show. */
function tokenHint(raw: string, prefix: string): string {
  return `${prefix}...${raw.slice(-4)}`
}

/**
 * Whether a token scope covers a permission string: `*`, the string itself, `<resource>:*` or `*:<capability>`.
 * Strings without a `:` (role-style, `admin`) are covered only by `*` or themselves.
 */
export function scopeCovers(scope: string, permission: string): boolean {
  return patternCovers(scope, permission)
}

/**
 * A token's permissions: its person's strings, narrowed to what its scopes cover. No scopes (or `*`): the person's
 * strings unchanged. A person holding `*` gets the token's scopes instead of `*`, wildcard scopes included: a
 * `*:read` token of a super-admin holds `*:read`, which covers every `<resource>:read` (see `evaluatePermission`).
 */
export function narrowByScopes(held: string[], scopes: string[] | null | undefined): string[] {
  if (!scopes || scopes.includes('*')) return held
  const kept = held.filter(p => scopes.some(s => scopeCovers(s, p)))
  if (held.includes('*')) {
    for (const s of scopes) if (!kept.includes(s)) kept.push(s)
  }
  return kept
}

/**
 * A token's scopes. `null` (the column is empty) means the token was never limited. Anything stored that is not a
 * list of strings covers nothing: a value that can't be read must not turn a limited token into an unlimited one.
 */
export function parseScopes(value: unknown): string[] | null {
  if (value == null) return null
  let parsed = value
  if (typeof value === 'string') {
    try {
      parsed = JSON.parse(value)
    }
    catch {
      return []
    }
    if (parsed === null) return null
  }
  return Array.isArray(parsed) ? parsed.filter((s): s is string => typeof s === 'string') : []
}

// ---------------------------------------------------------------------------
// Cache
// ---------------------------------------------------------------------------

interface CachedToken {
  hash: string
  resource: string
  recordId: string | number
  user: AuthUser
  /** The owner's and the token's rows, for `getPermissions` on each request. */
  userRow: any
  tokenRow: any
  scopes: string[] | null
  orgId: string | number | null
  expiresAt: Date | null
  cachedAt: number
}

class TokenCache {
  private byHash = new Map<string, CachedToken>()
  private byRecordKey = new Map<string, string>() // "resource:id" → hash
  private ttlMs: number
  private maxEntries: number

  constructor(ttlMs: number, maxEntries: number) {
    this.ttlMs = ttlMs
    this.maxEntries = maxEntries
    // No periodic timer: Cloudflare Workers disallow setInterval/setTimeout in global scope,
    // and runtimeSetup constructs this at isolate init. Expiry is handled lazily in get() (per
    // entry on read) and stale entries are swept in set() when the cache fills — see below.
  }

  get(hash: string): CachedToken | null {
    const entry = this.byHash.get(hash)
    if (!entry) return null
    if (Date.now() - entry.cachedAt > this.ttlMs) {
      this.deleteByHash(hash)
      return null
    }
    return entry
  }

  set(entry: CachedToken): void {
    if (this.byHash.size >= this.maxEntries) {
      // At capacity: first drop any expired entries (replaces the old periodic timer sweep),
      // then evict the oldest if still full (Map keeps insertion order).
      this.cleanup()
      if (this.byHash.size >= this.maxEntries) {
        const oldest = this.byHash.keys().next().value
        if (oldest) this.deleteByHash(oldest)
      }
    }
    this.byHash.set(entry.hash, entry)
    this.byRecordKey.set(`${entry.resource}:${entry.recordId}`, entry.hash)
  }

  invalidateByRecord(resource: string, id: string | number): void {
    const key = `${resource}:${id}`
    const hash = this.byRecordKey.get(key)
    if (hash) this.deleteByHash(hash)
  }

  private deleteByHash(hash: string): void {
    const entry = this.byHash.get(hash)
    if (entry) {
      this.byRecordKey.delete(`${entry.resource}:${entry.recordId}`)
    }
    this.byHash.delete(hash)
  }

  private cleanup(): void {
    const now = Date.now()
    for (const [hash, entry] of this.byHash) {
      if (now - entry.cachedAt > this.ttlMs) {
        this.deleteByHash(hash)
      }
    }
  }
}

// ---------------------------------------------------------------------------
// Plugin
// ---------------------------------------------------------------------------

/**
 * Create a full API token management + authentication plugin.
 *
 * Features:
 * - SHA-256/512 token hashing on create, one-time raw token reveal
 * - Bearer token authentication via context extender
 * - Scope enforcement (resource:operation) via pre-auth middleware
 * - Token rotation (`{ _rotate: true }` on update)
 * - Expiry, lastUsedAt tracking, in-memory cache
 * - Organization/team token support (sets context.tenant)
 * - Introspection endpoint (`GET /api/_token/introspect`, registered by the module — works inline and from a file)
 *
 * @example
 * ```ts
 * createApiTokenPlugin({
 *   resources: {
 *     apiKeys: {
 *       userRelation: { field: 'userId', resource: 'users' },
 *       scopeField: 'scopes',
 *       expiresField: 'expiresAt',
 *       lastUsedField: 'lastUsedAt',
 *     },
 *   },
 *   auth: { tokenPrefix: 'sk_' },
 * })
 * ```
 */
export function createApiTokenPlugin(options: ApiTokenPluginOptions): AutoApiPlugin {
  const {
    resources,
    hashAlgorithm = 'sha256',
    tokenLength = 32,
    lastUsedDebounceMs = 60_000,
    mapUser,
    getPermissions,
  } = options

  const authEnabled = options.auth?.enabled !== false
  const authHeader = options.auth?.header ?? 'Authorization'
  const authPrefix = options.auth?.prefix ?? 'Bearer'
  const tokenPrefix = options.auth?.tokenPrefix ?? ''

  const cacheEnabled = options.cache?.enabled !== false
  const cacheTtlMs = options.cache?.ttlMs ?? 300_000
  const cacheMaxEntries = options.cache?.maxEntries ?? 1_000

  const resourceNames = Object.keys(resources)

  function cfg(resource: string): ApiTokenResourceConfig & { secretField: string, userField: string, userResource: string } {
    const r = resources[resource]!
    return {
      ...r,
      secretField: r.secretField ?? 'key',
      userField: r.userRelation?.field ?? 'userId',
      userResource: r.userRelation?.resource ?? 'users',
    }
  }

  /** A stored row as a client sees it: the secret column shows the hint, never characters of the hash. */
  function masked(c: ReturnType<typeof cfg>, row: any): any {
    if (!row || !row[c.secretField]) return row
    const hint = (c.hintField && row[c.hintField]) || `${tokenPrefix}...`
    return { ...row, [c.secretField]: hint }
  }

  return pluginFromFactory('createApiTokenPlugin', [options], {
    name: 'api-token',
    version: '2.0.0',

    // -------------------------------------------------------------------
    // Runtime setup
    // -------------------------------------------------------------------
    runtimeSetup(ctx) {
      // Token cache
      const cache = cacheEnabled ? new TokenCache(cacheTtlMs, cacheMaxEntries) : null

      // Debounce tracker for lastUsedAt writes
      const lastUsedTimestamps = new Map<string, number>() // "resource:id" → epoch

      /** The person's strings (on every request: a changed role counts at once), narrowed by the token's scopes. */
      async function permissionsFor(context: HandlerContext, user: AuthUser, userRow: any, tokenRow: any, scopes: string[] | null): Promise<string[]> {
        const held = getPermissions ? await getPermissions(userRow, tokenRow, context) : (user.permissions || [])
        return narrowByScopes(held, scopes)
      }

      // ---------------------------------------------------------------
      // A. Context extender — Bearer token authentication
      // ---------------------------------------------------------------
      if (authEnabled) {
        ctx.extendContext(async (context: HandlerContext) => {
          // Read Authorization header
          const headerValue = getHeader(context.event, authHeader)
          if (!headerValue) return

          // Parse "Bearer <token>"
          const parts = headerValue.split(' ')
          if (parts.length !== 2 || parts[0] !== authPrefix) return
          const rawToken = parts[1]!

          // Validate token prefix if configured
          if (tokenPrefix && !rawToken.startsWith(tokenPrefix)) return

          // If we have a Bearer token with our prefix, always use token auth
          // (override any session-based user that was set by a Nitro plugin)
          if (context.user) {
            ctx.logger.debug(`Bearer token present: overriding session user ${context.user.id}`)
          }

          // Hash the raw token
          const hashed = hashToken(rawToken, hashAlgorithm)

          // Check cache first
          if (cache) {
            const cached = cache.get(hashed)
            if (cached) {
              // Check expiry
              if (cached.expiresAt && cached.expiresAt.getTime() < Date.now()) {
                ctx.logger.debug('Cached token expired')
                return
              }

              ctx.logger.debug(`Cache hit — user=${cached.user.id} scopes=${JSON.stringify(cached.scopes)}`)
              context.user = cached.user
              ;(context as any)._tokenScopes = cached.scopes
              context.authMethod = 'api-token'

              // Set tenant for org tokens
              if (cached.orgId != null) {
                const c = cfg(cached.resource)
                const tenantField = context.tenant?.field ?? c.orgField ?? 'organizationId'
                context.tenant = {
                  id: cached.orgId,
                  field: tenantField,
                  canAccessAllTenants: false,
                }
              }
              context.permissions = await permissionsFor(context, cached.user, cached.userRow, cached.tokenRow, cached.scopes)

              // Fire-and-forget lastUsedAt update
              updateLastUsed(context, cached.resource, cached.recordId)
              return
            }
          }

          // Query ALL configured token tables for a match
          for (const resName of resourceNames) {
            const c = cfg(resName)
            if (c.authEnabled === false) continue

            const table = context.schema[resName]
            if (!table) {
              ctx.logger.debug(`Table "${resName}" not found in schema — skipping`)
              continue
            }

            ctx.logger.debug(`Querying "${resName}" table for hash match (field: ${c.secretField})`)
            const [tokenRecord] = await context.db
              .select()
              .from(table)
              .where(eq(table[c.secretField], hashed))

            if (!tokenRecord) {
              ctx.logger.debug(`No match in "${resName}"`)
              continue
            }

            ctx.logger.debug(`Found token record id=${tokenRecord.id} in "${resName}"`)

            // A token in the trash is a revoked token.
            const softCol = getSoftDeleteColumn(table)
            if (softCol && tokenRecord[softCol] != null) return

            // Check expiry
            if (c.expiresField && tokenRecord[c.expiresField]) {
              const expiresAt = new Date(tokenRecord[c.expiresField])
              if (expiresAt.getTime() < Date.now()) return
            }

            // Load user — a registered resource, else any table in the full Drizzle schema
            const userTable = context.schema[c.userResource] ?? (context.db as any)?._?.fullSchema?.[c.userResource]
            if (!userTable) {
              // A misconfiguration, not a bad token: every token in this table would be refused, so say so.
              console.error(`[api-token] User table "${c.userResource}" (userRelation.resource of "${resName}") is neither a resource nor in the Drizzle schema — token refused`)
              continue
            }

            const userId = tokenRecord[c.userField]
            const [userRow] = await context.db
              .select()
              .from(userTable)
              .where(eq(userTable.id, userId))

            if (!userRow) continue

            // Map user
            const user: AuthUser = mapUser
              ? mapUser(userRow, tokenRecord)
              : {
                  id: userRow.id,
                  email: userRow.email,
                  roles: userRow.roles || (userRow.role ? [userRow.role] : []),
                  permissions: userRow.permissions || [],
                  ...userRow,
                }

            const scopes = c.scopeField ? parseScopes(tokenRecord[c.scopeField]) : null
            const orgId = c.orgField ? tokenRecord[c.orgField] ?? null : null
            const expiresAt = c.expiresField && tokenRecord[c.expiresField]
              ? new Date(tokenRecord[c.expiresField])
              : null

            context.user = user
            ;(context as any)._tokenScopes = scopes
            context.authMethod = 'api-token'

            // Set tenant for org tokens
            if (orgId != null) {
              const tenantField = context.tenant?.field ?? c.orgField ?? 'organizationId'
              context.tenant = {
                id: orgId,
                field: tenantField,
                canAccessAllTenants: false,
              }
            }
            context.permissions = await permissionsFor(context, user, userRow, tokenRecord, scopes)
            ctx.logger.debug(`Authenticated: user=${user.id} scopes=${JSON.stringify(scopes)} permissions=${JSON.stringify(context.permissions)}`)

            // Cache the result
            if (cache) {
              cache.set({
                hash: hashed,
                resource: resName,
                recordId: tokenRecord.id,
                user,
                userRow,
                tokenRow: tokenRecord,
                scopes,
                orgId,
                expiresAt,
                cachedAt: Date.now(),
              })
            }

            // Fire-and-forget lastUsedAt update
            updateLastUsed(context, resName, tokenRecord.id)
            return
          }

          ctx.logger.debug('No matching token found in any configured table')
        })

        ctx.logger.info('Bearer token authentication enabled')
      }

      // ---------------------------------------------------------------
      // B. Pre-auth middleware — Token scope enforcement
      // ---------------------------------------------------------------
      if (authEnabled) {
        ctx.addMiddleware({
          name: 'api-token-scope-check',
          stage: 'pre-auth',
          order: 50,
          handler(context: HandlerContext) {
            const scopes = (context as any)._tokenScopes as string[] | null | undefined
            // Not token auth, or no scopes configured → skip (unrestricted)
            if (!scopes) {
              ctx.logger.debug(`Scope check: No _tokenScopes set — skipping scope check (authMethod=${context.authMethod || 'none'})`)
              return
            }
            // Wildcard → unrestricted
            if (scopes.includes('*')) {
              ctx.logger.debug('Scope check: Wildcard scope (*) — unrestricted')
              return
            }

            // The endpoint's declared scope, else the operation's (list / get → read)
            const op = context.endpointScope
              ?? ((context.operation === 'list' || context.operation === 'get') ? 'read' : context.operation)

            const resource = context.resource
            // A `scope` with a colon is already the whole permission (`workspace:settings`).
            const needs = String(op).includes(':') ? String(op) : `${resource}:${op}`

            // A scope for the operation, or for the endpoint's named gate (`studioReleases:cut`).
            const allowed = scopes.some(s =>
              scopeCovers(s, needs)
              || (!!context.endpointName && scopeCovers(s, `${resource}:${context.endpointName}`)),
            )

            ctx.logger.debug(`Scope check: ${needs}${context.endpointName ? ` (${context.endpointName})` : ''} — scopes=${JSON.stringify(scopes)} — ${allowed ? 'ALLOWED' : 'DENIED'}`)

            if (!allowed) {
              throw createError({
                statusCode: 403,
                message: `Token scope does not allow ${needs}`,
              })
            }
          },
        })

        ctx.logger.info('Token scope enforcement enabled')
      }

      // ---------------------------------------------------------------
      // C. Per-resource lifecycle hooks
      // ---------------------------------------------------------------
      for (const resName of resourceNames) {
        const c = cfg(resName)

        // The hash, the owner and the organization are written by the hooks below, never by a request body:
        // declared server-owned, they are not required by the generated create schema (a client sends only
        // `name` / `scopes`) and are dropped from bodies.
        addProtectedFields(resName, [c.secretField, c.userField, ...(c.orgField ? [c.orgField] : []), ...(c.hintField ? [c.hintField] : [])])

        // `{ _rotate: true }` is not a column, so update validation drops it before the hooks run. Read it from
        // the raw body first (h3 caches the body, so validation still reads it).
        ctx.addMiddleware({
          name: 'api-token-rotate-flag',
          stage: 'pre-auth',
          resources: [resName],
          operations: ['update'],
          async handler(context: HandlerContext) {
            const raw = await readBody(context.event).catch(() => null)
            if (raw && typeof raw === 'object' && (raw as any)._rotate === true) (context as any)._rotateToken = true
          },
        })

        ctx.addHook(resName, {
          // -- beforeCreate: generate & hash token -----------------------
          beforeCreate(data: any, context: HandlerContext) {
            const rawToken = generateRawToken(tokenPrefix, tokenLength)
            const hashed = hashToken(rawToken, hashAlgorithm)

            // Stash raw value for afterCreate
            ;(context as any)._rawToken = rawToken

            // A token signs in as its owner (and, for team tokens, its organization), so both are always the
            // caller's — never taken from the body, where they would let anyone mint a key for someone else.
            if (!context.user) throw createError({ statusCode: 401, message: 'Authentication required to create a token' })
            const result: any = { ...data, [c.secretField]: hashed, [c.userField]: context.user.id }
            if (c.hintField) result[c.hintField] = tokenHint(rawToken, tokenPrefix)
            if (c.orgField) result[c.orgField] = context.tenant?.id ?? null

            return result
          },

          // -- afterCreate: reveal raw token once -----------------------
          afterCreate(result: any, context: HandlerContext) {
            const rawToken = (context as any)._rawToken
            if (rawToken) {
              return { ...result, [c.secretField]: rawToken }
            }
            return result
          },

          // -- afterGet / afterList: never the hash, the hint instead ----
          afterGet(result: any, _context: HandlerContext) {
            return masked(c, result)
          },

          afterList(results: any[], _context: HandlerContext) {
            if (!results) return results
            return results.map(item => masked(c, item))
          },

          // -- beforeUpdate: block secret writes, support rotation ------
          beforeUpdate(_id: string | number, data: any, context: HandlerContext) {
            const updated = { ...data }
            // Owner and organization are fixed at creation (see beforeCreate).
            Reflect.deleteProperty(updated, c.userField)
            if (c.orgField) Reflect.deleteProperty(updated, c.orgField)

            // Handle token rotation (the flag is captured before validation — see the rotate-flag middleware)
            if (updated._rotate === true || (context as any)._rotateToken === true) {
              delete updated._rotate
              const rawToken = generateRawToken(tokenPrefix, tokenLength)
              const hashed = hashToken(rawToken, hashAlgorithm)
              updated[c.secretField] = hashed
              if (c.hintField) updated[c.hintField] = tokenHint(rawToken, tokenPrefix)
              ;(context as any)._rawToken = rawToken
            }
            else {
              // Block direct writes to the secret field (and its hint)
              Reflect.deleteProperty(updated, c.secretField)
              if (c.hintField) Reflect.deleteProperty(updated, c.hintField)
            }

            return updated
          },

          // -- afterUpdate: reveal new token if rotated -----------------
          afterUpdate(result: any, context: HandlerContext) {
            const rawToken = (context as any)._rawToken
            // Any change counts at once: narrowed scopes and an earlier expiry, not only a new secret.
            if (cache && result?.id) cache.invalidateByRecord(resName, result.id)
            if (rawToken) {
              return { ...result, [c.secretField]: rawToken }
            }
            return masked(c, result)
          },

          // -- afterDelete: invalidate cache ----------------------------
          afterDelete(id: string | number, _context: HandlerContext) {
            if (cache) {
              cache.invalidateByRecord(resName, id)
            }
          },
        })
      }

      // ---------------------------------------------------------------
      // D. Introspection endpoint handler (stored on globalThis)
      // ---------------------------------------------------------------
      ;(globalThis as any).__apiTokenIntrospect = async (context: HandlerContext) => {
        if (context.authMethod !== 'api-token') {
          throw createError({ statusCode: 401, message: 'Not authenticated with an API token' })
        }

        // Find which token resource and record this is
        const rawToken = getHeader(context.event, authHeader)?.split(' ')[1]
        if (!rawToken) {
          throw createError({ statusCode: 401, message: 'Missing token' })
        }

        const hashed = hashToken(rawToken, hashAlgorithm)

        for (const resName of resourceNames) {
          const c = cfg(resName)
          if (c.authEnabled === false) continue

          const table = context.schema[resName]
          if (!table) continue

          const [record] = await context.db
            .select()
            .from(table)
            .where(eq(table[c.secretField], hashed))

          if (!record) continue

          const result: Record<string, any> = {
            resource: resName,
            id: record.id,
          }

          // Include non-sensitive fields
          if (record.name) result.name = record.name
          if (c.hintField && record[c.hintField]) result.hint = record[c.hintField]
          if (c.scopeField && record[c.scopeField]) {
            result.scopes = parseScopes(record[c.scopeField])
          }
          if (c.expiresField && record[c.expiresField]) {
            result.expiresAt = record[c.expiresField]
          }
          if (c.lastUsedField && record[c.lastUsedField]) {
            result.lastUsedAt = record[c.lastUsedField]
          }
          if (c.orgField && record[c.orgField]) {
            result.organizationId = record[c.orgField]
          }

          return { data: result }
        }

        throw createError({ statusCode: 404, message: 'Token record not found' })
      }

      // ---------------------------------------------------------------
      // Helper: debounced lastUsedAt update
      // ---------------------------------------------------------------
      function updateLastUsed(context: HandlerContext, resource: string, recordId: string | number): void {
        const c = cfg(resource)
        if (!c.lastUsedField) return

        const key = `${resource}:${recordId}`
        const lastWrite = lastUsedTimestamps.get(key)
        const now = Date.now()

        if (lastWrite && now - lastWrite < lastUsedDebounceMs) return

        lastUsedTimestamps.set(key, now)

        // Fire-and-forget
        const table = context.schema[resource]
        if (!table) return

        const parsedId = typeof recordId === 'string' && /^\d+$/.test(recordId)
          ? Number.parseInt(recordId, 10)
          : recordId

        context.db
          .update(table)
          .set({ [c.lastUsedField]: new Date() })
          .where(eq(table.id, parsedId))
          .catch(() => {
            // Silently ignore - lastUsedAt is best-effort
          })
      }

      ctx.logger.info(`API token plugin enabled for: ${resourceNames.join(', ')}`)
    },
  })
}
