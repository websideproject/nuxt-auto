// Types for developing this package, which has Nitro v2 installed (src/runtime/server/nitro.ts).
declare module '#nuxt-auto-api-nitro' {
  export { defineTask, useRuntimeConfig } from 'nitropack/runtime'
}

declare module 'nitro/runtime-config' {
  export function useRuntimeConfig(): any
}

declare module 'nitro/task' {
  export { defineTask } from 'nitropack/runtime'
}
