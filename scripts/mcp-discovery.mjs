export async function checkMcpDiscovery(origin, send) {
  const failures = []
  const check = (ok, message) => { if (!ok) failures.push(message) }
  const html = res => /html/i.test(res.headers["content-type"] ?? "") || res.text.trimStart().startsWith("<")
  const json = (path, res) => {
    check(res.status === 200 && /^application\/json\b/i.test(res.headers["content-type"] ?? ""), `${path}: expected JSON, got ${res.status} ${res.headers["content-type"]}`)
    try {
      const value = JSON.parse(res.text)
      if (value && typeof value === "object" && !Array.isArray(value)) return value
    } catch {}
    failures.push(`${path}: expected a JSON object`)
  }

  const resourcePath = "/.well-known/oauth-protected-resource/mcp"
  for (const method of ["initialize", "tools/list"]) {
    const params = method === "initialize" ? { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "smoke", version: "1" } } : {}
    const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method, params })
    const mcp = await send("/mcp", { method: "POST", body })
    check(mcp.status === 401, `${method} without auth: expected 401, got ${mcp.status}${html(mcp) ? " (HTML)" : ""}`)
    check(mcp.headers["www-authenticate"] === `Bearer resource_metadata="${origin}${resourcePath}"`,
      `${method}: WWW-Authenticate is ${mcp.headers["www-authenticate"]}`)
  }

  const resource = json(resourcePath, await send(resourcePath))
  if (!resource) return failures
  check(resource.resource === `${origin}/mcp`, `protected-resource: resource is ${resource.resource}`)
  check(resource.resource_name === "Everyplace", `protected-resource: resource_name is ${resource.resource_name}`)
  check(resource.resource_documentation === `${origin}/docs#connect-an-agent`, `protected-resource: resource_documentation is ${resource.resource_documentation}`)
  const issuers = resource.authorization_servers
  if (!Array.isArray(issuers) || issuers.length === 0) {
    failures.push(`protected-resource: authorization_servers is ${JSON.stringify(issuers)}`)
    return failures
  }

  const paths = new Map()
  for (const issuer of issuers) {
    const url = typeof issuer === "string" && URL.parse(issuer)
    if (!url || url.origin !== origin || url.username || url.password || issuer.includes("?") || issuer.includes("#")) {
      failures.push(`protected-resource: invalid authorization server ${JSON.stringify(issuer)}`)
      continue
    }
    const suffix = url.pathname.replace(/\/+$/, "")
    for (const path of [
      `/.well-known/oauth-authorization-server${suffix}`,
      `/.well-known/openid-configuration${suffix}`,
      `${suffix}/.well-known/openid-configuration`,
    ]) {
      if (!paths.has(path)) paths.set(path, new Set())
      paths.get(path).add(issuer)
    }
  }
  for (const alias of ["/.well-known/oauth-authorization-server", "/.well-known/openid-configuration"]) {
    if (!paths.has(alias)) paths.set(alias, new Set(issuers))
  }
  for (const [path, expectedIssuers] of paths) {
    const meta = json(path, await send(path))
    if (!meta) continue
    check(expectedIssuers.has(meta.issuer), `${path}: issuer is ${meta.issuer}, expected ${[...expectedIssuers].join(" or ")}`)
    for (const key of ["authorization_endpoint", "token_endpoint"]) {
      check(typeof meta[key] === "string" && meta[key].startsWith(`${origin}/`), `${path}: ${key} is ${meta[key]}`)
    }
  }
  return failures
}
