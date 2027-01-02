import { readFileSync } from "node:fs"
import { join } from "node:path"
import { parseArgs, parseEnv } from "node:util"

const usage = "everyplace triage [--json | --guide]"
const legacy = route => route === "loopback-8317" || route === "loopback-18317"

// A port is a clue. Only a live request can identify the service behind it.
function route(value, routeOf) {
  if (!value) return "default"
  if (typeof value !== "string" || !URL.canParse(value)) return "unknown"
  const category = routeOf(value)
  const { port } = new URL(value)
  if (category !== "remote-proxy" && ["8317", "18317", "8318", "8319"].includes(port)) return "loopback-" + port
  return category
}

const isRecord = value => typeof value === "object" && value !== null && !Array.isArray(value)
const withoutBom = text => (text.startsWith("\uFEFF") ? text.slice(1) : text)
function readText(file) {
  try {
    return readFileSync(file, "utf8")
  } catch (error) {
    if (error?.code === "ENOENT") return undefined
    throw error
  }
}

async function inspect({ home, store, agentEnv }, env) {
  const [{ parse: parseToml }, { locations }, { doctorMcp }, { codexRoutes, installedSkills, routeOf }] = await Promise.all([
    import("smol-toml"),
    import("./agent-files.mjs"),
    import("./doctor-mcp.mjs"),
    import("./setup.mjs"),
  ])
  const readToml = text => parseToml(text, { integersAsBigInt: "asNeeded" })
  const review = []
  const flag = (id, action) => review.push({ id, action })
  function config(file, id, parse = JSON.parse) {
    try {
      const text = readText(file)
      if (text === undefined) return {}
      const value = parse(withoutBom(text))
      if (isRecord(value)) return value
    } catch {
      // Parser errors can include the original line, including credentials.
    }
    flag(id, "Check permissions and syntax before changing this configuration.")
    return null
  }

  const claudeHome = locations("claude", home, agentEnv).home
  const claude = config(join(claudeHome, "settings.json"), "claude-settings")
  const codex = locations("codex", home, agentEnv)
  const models = config(codex.mcp.files[0], "codex-config", readToml)
  const hooks = config(codex.hooks.file, "codex-hooks")
  const service = config(join(home, ".config", "everyplace", "teleproxy.env"), "teleproxy-env", parseEnv)
  const mcp = doctorMcp(home, agentEnv)
  const skills = installedSkills(store, home, claudeHome, codex)
  const selected = models && codexRoutes(models)
  const routes = {
    claude: claude ? route(claude.env?.ANTHROPIC_BASE_URL || env.ANTHROPIC_BASE_URL, routeOf) : "unknown",
    codex: selected ? route(selected.base, routeOf) : "unknown",
    catalog: selected ? route(selected.catalog, routeOf) : "unknown",
    upstream: route(env.TELEPROXY_UPSTREAM_URL, routeOf),
    service: service ? route(service.TELEPROXY_UPSTREAM_URL, routeOf) : "unknown",
  }

  if (Object.values(routes).includes("unknown") && claude && models && service)
    flag("unknown-route", "Check the configured URLs locally before switching clients.")
  const auth = [claude?.env, env].some(source => source?.ANTHROPIC_AUTH_TOKEN || source?.ANTHROPIC_API_KEY)
  if ((claude && routes.claude !== "default") || auth)
    flag("claude-gateway", "Check Claude Code in a separate signed-in Claude config directory. Inventory HTTP Messages clients separately.")
  if (routes.codex === "default" && selected?.custom)
    flag("custom-provider", "Confirm the selected provider endpoint in Codex before changing it.")
  if (legacy(routes.codex)) flag("codex-provider", "Test the selected Codex provider against the new Responses endpoint.")
  if (legacy(routes.catalog)) flag("codex-catalog", "Move model_catalog_url and check the model list in a fresh client.")
  if (legacy(routes.upstream) || legacy(routes.service)) flag("upstream", "Check where the upstream or its SSH tunnel terminates.")
  if ([env, service].some(source => source?.TELEPROXY_CODEX_FALLBACK_PORT || source?.TELEPROXY_CODEX_FALLBACK_KEY_FILE))
    flag("codex-fallback", "Verify the Codex standby independently before retiring the old tunnel.")
  if ([env, service].some(source => source?.TELEPROXY_MESSAGES_PORT || source?.TELEPROXY_MESSAGES_KEY_FILE))
    flag("messages", "Verify the separate Messages upstream before removing its tunnel.")
  if (!env.TELEPROXY_POOL_DIR && (env.EVERYPLACE_TELEPROXY_KEY_FILE || env.EVERYPLACE_POOL_KEY_FILE))
    flag("quota", "Check the reporter's environment. Set TELEPROXY_POOL_DIR on the native primary before sharing quotas.")
  if ([claude, hooks].some(file => /\bfleetrc\b/i.test(JSON.stringify(file?.hooks?.SessionStart))))
    flag("fleetrc", "Run everyplace migrate and verify skill links before retiring the fleetrc SessionStart hook.")
  if (Object.values(mcp).some(count => count === null))
    flag("mcp-config", "Check unreadable MCP settings locally with everyplace migrate.")
  if (Object.values(mcp).some(count => count?.executor))
    flag("executor", "Verify a read through each replacement connection before removing Executor.")

  return { routes, skills, mcp, review }
}

export async function triage(args, where, env, log) {
  const { values } = parseArgs({ args, options: {
    json: { type: "boolean" }, guide: { type: "boolean" }, help: { type: "boolean", short: "h" },
  } })
  if (values.json && values.guide) throw new Error(usage)
  if (values.help || values.guide) {
    log(values.guide ? readFileSync(new URL("../MIGRATION.md", import.meta.url), "utf8") : usage)
    return 0
  }
  const report = await inspect(where, env)
  if (values.json) log(JSON.stringify(report, null, 2))
  else {
    log("Local migration checks · configuration only")
    for (const [name, route] of Object.entries(report.routes)) log(`  ${name}  ${route}`)
    for (const [name, count] of Object.entries(report.skills)) log(`  ${name} skills  ${count.everyplace} managed, ${count.elsewhere} elsewhere`)
    for (const [name, count] of Object.entries(report.mcp)) log(`  ${name} MCP  ${count ? count.configured + " configured, " + count.executor + " via Executor" : "unreadable"}`)
    log(report.review.length ? "Review before switching" : "No known local migration issues found. Live routes still need verification.")
    for (const item of report.review) log(`- [${item.id}] ${item.action}`)
    log("Run everyplace triage --guide for service, tunnel, live request and rollback checks.")
  }
  return report.review.length ? 2 : 0
}
