import assert from "node:assert/strict"
import { test } from "node:test"
import { checkMcpDiscovery } from "../scripts/mcp-discovery.mjs"

const origin = "https://worker.example"
const resourcePath = "/.well-known/oauth-protected-resource/mcp"
const authServer = "/.well-known/oauth-authorization-server"
const openId = "/.well-known/openid-configuration"
const issuerPath = "/custom/auth"
const issuer = `${origin}${issuerPath}`
const json = value => ({ status: 200, headers: { "content-type": "application/json" }, text: JSON.stringify(value) })

function worker(advertisedIssuer, overrides = {}) {
  const paths = []
  const send = async (path, options) => {
    paths.push(path === "/mcp" ? JSON.parse(options.body).method : path)
    if (path === "/mcp") {
      assert.equal(options?.method, "POST")
      return { status: 401, headers: { "www-authenticate": `Bearer resource_metadata="${origin}${resourcePath}"` }, text: "" }
    }
    if (path === resourcePath) return overrides[path] ?? json({ resource: `${origin}/mcp`, resource_name: "Everyplace", resource_documentation: `${origin}/docs#connect-an-agent`, authorization_servers: [advertisedIssuer] })
    return overrides[path] ?? json({ issuer: advertisedIssuer, authorization_endpoint: `${issuer}/authorize`, token_endpoint: `${issuer}/token` })
  }
  return { paths, send }
}

test("MCP discovery follows the advertised issuer and preserves aliases", async () => {
  const { paths, send } = worker(issuer)
  assert.deepEqual(await checkMcpDiscovery(origin, send), [])
  assert.deepEqual(paths, ["initialize", "tools/list", resourcePath, `${authServer}${issuerPath}`, `${openId}${issuerPath}`, `${issuerPath}${openId}`, authServer, openId])
})

test("MCP discovery rejects HTML at an issuer-derived route even if aliases work", async () => {
  const path = `${authServer}${issuerPath}`
  const { send } = worker(issuer, { [path]: { status: 200, headers: { "content-type": "text/html" }, text: "<html>fallback</html>" } })
  const failures = await checkMcpDiscovery(origin, send)
  assert.ok(failures.includes(`${path}: expected JSON, got 200 text/html`))
})

test("MCP discovery rejects a different issuer on the same origin", async () => {
  const path = `${issuerPath}${openId}`
  const { send } = worker(issuer, { [path]: json({ issuer: origin, authorization_endpoint: `${issuer}/authorize`, token_endpoint: `${issuer}/token` }) })
  assert.deepEqual(await checkMcpDiscovery(origin, send), [`${path}: issuer is ${origin}, expected ${issuer}`])
})

test("MCP discovery requests each metadata route once for a root issuer", async () => {
  const { paths, send } = worker(`${origin}/`)
  assert.deepEqual(await checkMcpDiscovery(origin, send), [])
  assert.deepEqual(paths, ["initialize", "tools/list", resourcePath, authServer, openId])
})

test("MCP discovery catches an anonymous tool listing and missing connector metadata", async () => {
  const { send } = worker(origin, { [resourcePath]: json({ resource: `${origin}/mcp`, authorization_servers: [origin] }) })
  const failures = await checkMcpDiscovery(origin, (path, options) =>
    path === "/mcp" && JSON.parse(options.body).method === "tools/list" ? json({ tools: [] }) : send(path, options))
  assert.ok(failures.some(message => message.includes("tools/list")))
  assert.ok(failures.some(message => message.includes("resource_name")))
  assert.ok(failures.some(message => message.includes("resource_documentation")))
})
