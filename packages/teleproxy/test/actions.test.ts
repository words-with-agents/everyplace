import assert from "node:assert/strict"
import { once } from "node:events"
import { createServer, type Server } from "node:http"
import test from "node:test"
import { exportSPKI, generateKeyPair, SignJWT } from "jose"
import { createTeleproxy, loadConfig } from "../src/server.ts"

test("the dedicated Actions listener accepts only signed model requests for its machine", async t => {
  const keys = await generateKeyPair("EdDSA", { extractable: true })
  const machineId = "mc_one"
  const listen = async (server: Server) => {
    server.listen(0, "127.0.0.1")
    await once(server, "listening")
    t.after(() => { server.close() })
    const address = server.address()
    assert.ok(address && typeof address !== "string")
    return "http://127.0.0.1:" + address.port
  }
  const seen: string[] = []
  const upstream = await listen(createServer((req, res) => {
    seen.push(req.headers.authorization ?? "")
    res.end("{}")
  }))
  const env = {
    TELEPROXY_ACTIONS_PUBLIC_KEY: btoa(await exportSPKI(keys.publicKey)),
    TELEPROXY_ACTIONS_MACHINE_ID: machineId,
    TELEPROXY_UPSTREAM_URL: upstream, TELEPROXY_UPSTREAM_KEY: "local-only",
  }
  assert.throws(() => loadConfig({ ...env, TELEPROXY_CLIENT_TOKEN: "a".repeat(32) }))
  assert.throws(() => loadConfig({ ...env, TELEPROXY_ACTIONS_MACHINE_ID: "" }))
  const config = loadConfig(env)
  assert.ok(config.actions)
  const logs: string[] = []
  const url = await listen(createTeleproxy(config, line => logs.push(line)))
  const sign = (aud = machineId, exp = "2h") => new SignJWT({ repositoryId: "123", runId: "456" })
    .setProtectedHeader({ alg: "EdDSA", typ: "teleproxy+jwt" }).setIssuer("everyplace-actions")
    .setAudience(aud).setIssuedAt(Math.floor(Date.now() / 1000) + 5).setExpirationTime(exp).sign(keys.privateKey)
  const token = await sign()
  const send = async (path: string, value: string, base = url) => {
    const response = await fetch(base + path, {
      method: path === "/v1/models" ? "GET" : "POST",
      headers: { authorization: "Bearer " + value, "content-type": "application/json" },
      body: path === "/v1/models" ? undefined : "{}",
    })
    await response.text()
    return response.status
  }
  assert.equal(await send("/v1/models", token), 200)
  assert.equal(await send("/v1/chat/completions", token), 200)
  assert.equal(await send("/v1/responses", token), 403)
  assert.equal(await send("/v1/messages", token), 403)
  for (const invalid of ["invalid", token + "x", await sign("mc_other"), await sign(machineId, "-1m")])
    assert.equal(await send("/v1/models", invalid), 401)
  const ordinary = await listen(createTeleproxy(loadConfig({
    TELEPROXY_CLIENT_TOKEN: "a".repeat(32), TELEPROXY_UPSTREAM_URL: upstream, TELEPROXY_UPSTREAM_KEY: "local-only",
  }), () => {}))
  assert.equal(await send("/v1/models", token, ordinary), 401)
  assert.deepEqual(seen, ["Bearer local-only", "Bearer local-only"])
  assert.equal(JSON.parse(logs[0]!).runId, "456")
  assert.equal(JSON.parse(logs[0]!).repositoryId, "123")
  assert.equal(JSON.parse(logs[0]!).client, "actions:123")
  assert.ok(!logs.join("").includes(token))
})
