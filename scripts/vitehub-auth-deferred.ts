import { useServerEnv } from "#vitehub/env/server"
import { setAuthRuntimeEnvResolver } from "@vite-hub/auth/runtime/server"

// Register the server env resolver globally without statically importing the auth definition
// so Better Auth and Drizzle stay out of the Cloudflare Worker cold-start closure.
export default function viteHubAuthDeferredRuntime() {
  setAuthRuntimeEnvResolver(useServerEnv)
}
