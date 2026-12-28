// What the server code needs from Nitro itself, in one place: `#nuxt-auto-api-nitro` is this file on Nitro v2 and
// `nitro.v3.ts` on Nitro v3 (module.ts). Nothing else imports `nitropack` or `nitro`.
export { defineTask, useRuntimeConfig } from 'nitropack/runtime'
