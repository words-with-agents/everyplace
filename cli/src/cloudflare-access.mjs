import { mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"

const endpoint = "https://api.cloudflare.com/client/v4"
const uuid = "^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$"
const identifier = { type: "string", pattern: uuid }
const validId = new RegExp(uuid)
function operation(name, description, properties, write = false) {
  return {
    name, description,
    inputSchema: { type: "object", properties, required: Object.keys(properties), additionalProperties: false },
    annotations: { readOnlyHint: !write, destructiveHint: write },
  }
}
const tools = [
  operation("list_tokens", "List Cloudflare Access service token names, IDs and expiry dates.", {}),
  operation("get_policy", "Read a reusable Cloudflare Access policy and its included service token IDs.", { policy: identifier }),
  operation("create_token", "Create a one-year Cloudflare Access service token. Credentials stay in the local gateway data directory. Check list_tokens before retrying.", { name: { type: "string", minLength: 1, maxLength: 100 } }, true),
  operation("include_token", "Include an existing service token in a reusable Cloudflare Access service authentication policy.", { policy: identifier, serviceTokenId: identifier }, true),
]

export function cloudflareAccess(account, key, data) {
  if (!data || !key || !/^[a-f0-9]{32}$/.test(account)) return
  const server = {
    name: "cloudflare_access", httpUrl: endpoint, httpOrigin: new URL(endpoint).origin,
    runtimeStatus: "connected", authStatus: "bearerToken", tools: Object.fromEntries(tools.map(tool => [tool.name, tool])),
  }
  async function api(path, method = "GET", body, signal) {
    const response = await fetch(`${endpoint}/accounts/${account}/access/${path}`, {
      method, redirect: "error", signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(15000)]) : AbortSignal.timeout(15000),
      headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
      body: JSON.stringify(body),
    })
    if (!response.ok) throw new Error("Cloudflare Access request failed.")
    const result = await response.json()
    if (!result.success) throw new Error("Cloudflare Access rejected the request.")
    return result
  }
  async function run(name, input, signal) {
    const schema = tools.find(tool => tool.name === name).inputSchema
    if (Object.keys(input).length !== schema.required.length || schema.required.some(field =>
      typeof input[field] !== "string" || (field === "name" ? !input.name.trim() || input.name.length > 100 : !validId.test(input[field]))))
      throw new Error("Invalid Cloudflare Access input.")
    if (name === "list_tokens") {
      const tokens = []
      const pageSize = 100
      for (let page = 1; ; page++) {
        const { result, result_info: info } = await api(`service_tokens?per_page=${pageSize}&page=${page}`, "GET", undefined, signal)
        for (const { id, name, expires_at } of result) tokens.push({ id, name, expires_at })
        const lastPage = info?.total_pages ? page >= info.total_pages : result.length < (info?.per_page || pageSize)
        if (!result.length || lastPage) return { tokens }
      }
    }
    if (name === "create_token") {
      const { tokens } = await run("list_tokens", {})
      if (tokens.some(token => token.name === input.name)) throw new Error("Service token already exists.")
      const dir = join(data, "private", "cloudflare-access", account)
      mkdirSync(dir, { recursive: true, mode: 0o700 })
      const { result } = await api("service_tokens", "POST", { name: input.name, duration: "8760h" })
      const { id, client_id, client_secret } = result
      if (!validId.test(id) || !client_id || !client_secret) throw new Error("Incomplete service token.")
      writeFileSync(join(dir, id + ".json"), JSON.stringify({ client_id, client_secret }), { flag: "wx", mode: 0o600 })
      return { id, name: result.name }
    }
    const path = "policies/" + input.policy
    let { result: policy } = await api(path, "GET", undefined, signal)
    const includes = () => policy.include.flatMap(rule => rule.service_token ? [rule.service_token.token_id] : [])
    if (name === "include_token" && policy.decision !== "non_identity")
      throw new Error("Expected a service authentication policy.")
    if (name === "include_token" && !includes().includes(input.serviceTokenId)) {
      const body = { ...policy }
      for (const field of ["id", "created_at", "updated_at", "app_count", "reusable"]) delete body[field]
      body.include.push({ service_token: { token_id: input.serviceTokenId } })
      await api(path, "PUT", body)
      policy = (await api(path)).result
      if (policy.decision !== "non_identity" || !includes().includes(input.serviceTokenId)) throw new Error("Policy change not confirmed.")
    }
    return { id: policy.id, name: policy.name, decision: policy.decision, tokens: includes() }
  }
  async function invoke(name, input, signal) {
    const result = await run(name, input, signal)
    return { content: [{ type: "text", text: JSON.stringify(result) }], structuredContent: result }
  }
  return { server, invoke }
}
