const CONFIG_CHUNK_ID = /\/@vite-hub\/ui\/dist\/config-[^/]+\.js$/
const STATIC_MOTION_IMPORTS = [
  /^import\s+\{[^}]*\bvRing\b[^}]*\}\s+from\s+["']\.\/parts\/components\/motion\.js["'];?\r?\n/m,
  /^import\s+\{[^}]*\bsetMotionPressMode\b[^}]*\}\s+from\s+["']\.\/motion-core-[^"']+\.js["'];?\r?\n/m,
  /^import\s+\{[^}]*\binstallMotion\b[^}]*\}\s+from\s+["']\.\/motion-[^"']+\.js["'];?\r?\n/m,
]
const EAGER_PLUGIN_FN = /function createViteHubUI\(options = \{\}\) \{\s*return createUIPlugin\(options, vRing, \(app, press\) => \{\s*if \(press !== void 0\) setMotionPressMode\(press\);\s*app\.onUnmount\(installMotion\(\)\);\s*\}\);\s*\}/

// @vite-hub/ui bundles createViteHubUI and createViteHubUIWithDeferredMotion in one config chunk.
// Strip the unused eager motion imports so Rolldown does not hoist motion-core into the client entry chunk.
export function rewriteViteHubUIConfig(code: string): string | null {
  if (!code.includes("function createViteHubUIWithDeferredMotion(")) return null
  if (!EAGER_PLUGIN_FN.test(code)) return null
  let next = code.replace(EAGER_PLUGIN_FN, "function createViteHubUI(options = {}) {\n\treturn createViteHubUIWithDeferredMotion(options);\n}")
  for (const pattern of STATIC_MOTION_IMPORTS) next = next.replace(pattern, "")
  next = next.replaceAll('import("./motion.js")', '(import.meta.server ? Promise.resolve(null) : import("./motion.js"))')
  next = next.replaceAll("({ ring }) => ring(element)", "(motion) => motion?.ring(element)")
  next = next.replaceAll("if (stopped) return;", "if (stopped || !motion) return;")
  return next === code ? null : next
}

export function viteHubUIDeferMotionPlugin() {
  return {
    name: "everyplace-vitehub-ui-defer-motion",
    transform(code: string, id: string) {
      const normalized = id.split("?", 1)[0]?.replaceAll("\\", "/") ?? ""
      if (!CONFIG_CHUNK_ID.test(normalized)) return null
      const transformed = rewriteViteHubUIConfig(code)
      return transformed ? { code: transformed, map: { mappings: "" } } : null
    },
  }
}
