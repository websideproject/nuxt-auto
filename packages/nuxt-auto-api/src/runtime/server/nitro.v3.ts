// `#nuxt-auto-api-nitro` on Nitro v3 (see nitro.ts). `nitro` is the app's, only there when it builds with v3.
import { useRuntimeConfig as runtimeConfig } from 'nitro/runtime-config'

export { defineTask } from 'nitro/task'

/** v3 has no config per request: the event some callers pass is v2's. */
export const useRuntimeConfig = (_event?: unknown): any => runtimeConfig()
