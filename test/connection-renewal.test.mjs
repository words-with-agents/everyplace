import assert from "node:assert/strict"
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { createCodexMcpSession } from "../cli/src/connections.mjs"

// Like Codex, each child keeps the sign-ins it read when it started.
const CODEX = `#!${process.execPath}
const fs = require("node:fs")
fs.appendFileSync("starts", ".")
const held = JSON.parse(fs.readFileSync(".credentials.json", "utf8"))
const revoked = token => fs.existsSync("revoked") && fs.readFileSync("revoked", "utf8") === token
require("node:readline").createInterface({ input: process.stdin }).on("line", line => {
  const { id, method, params } = JSON.parse(line)
  const send = result => console.log(JSON.stringify({ id, result }))
  if (method === "initialized") return
  if (method === "thread/start") return send({ thread: { id: "fixture" } })
  if (method === "mcpServerStatus/list") {
    const runtimeStatus = revoked("startup") && params.serverName === "mail" ? "authenticationRequired" : "connected"
    return send({ data: [{ name: params.serverName, authStatus: "oAuth", runtimeStatus }] })
  }
  if (method !== "mcpServer/tool/call") return send({})
  const token = held[params.server].access_token
  fs.appendFileSync("calls", params.server + "." + params.tool + " " + token + "\\n")
  if (revoked(token) && params.tool === "reject") return console.log(JSON.stringify({ id, error: { code: -32603, message: "Authentication required" } }))
  if (revoked(token) || params.tool === "invalid") return send({ isError: true, content: [{ type: "text", text: "Failed" }] })
  send({ content: [{ type: "text", text: token }] })
})
`

const signIn = name => ({
  server_name: name, server_url: `https://${name}.example/mcp`, client_id: `${name}-client`,
  access_token: `${name}-1`, refresh_token: `${name}-refresh-1`, expires_at: 1, scopes: ["read"],
})
const account = (sub, count) => JSON.stringify({
  auth_mode: "chatgpt", last_refresh: count,
  tokens: { account_id: "workspace", access_token: count, refresh_token: count, id_token: `e30.${Buffer.from(JSON.stringify({ sub, iat: count })).toString("base64url")}.` },
})

function fixture(t) {
  const home = mkdtempSync(join(tmpdir(), "connection-renewal-"))
  const at = name => join(home, name)
  const saved = { mail: signIn("mail"), docs: signIn("docs") }
  const save = () => writeFileSync(at(".credentials.json"), JSON.stringify(saved))
  save()
  writeFileSync(at("config.toml"), 'mcp_oauth_credentials_store = "file"\n')
  writeFileSync(at("auth.json"), account("me", 1))
  writeFileSync(at("codex"), CODEX, { mode: 0o700 })
  const session = createCodexMcpSession({ PATH: home, CODEX_HOME: home }, home)
  t.after(async () => {
    await session.close()
    rmSync(home, { recursive: true, force: true })
  })
  const call = (tool, fresh) => name => session.use(([server], invoke) => invoke(server, tool, {}), { waitFor: name, fresh })
  return {
    at, saved, save, session, call, read: call("read"), write: call("save", true),
    // Some services keep the refresh token when they renew the access token.
    renew(name, { count = 2, rotate = false } = {}) {
      Object.assign(saved[name], { access_token: `${name}-${count}`, expires_at: count })
      if (rotate) saved[name].refresh_token = `${name}-refresh-${count}`
      save()
    },
    starts: () => readFileSync(at("starts"), "utf8").length,
    calls: () => existsSync(at("calls")) ? readFileSync(at("calls"), "utf8").trim().split("\n") : [],
  }
}

test("a renewed token keeps the connection for every server", async t => {
  const { read, write, renew, starts } = fixture(t)
  await read("docs")
  renew("mail")
  await read("mail")
  renew("mail", { rotate: true })
  await read("docs")
  await write("docs")
  assert.equal(starts(), 1)
})

test("a search starts one new connection after a refresh token changed", async t => {
  const { session, renew, starts } = fixture(t)
  const search = () => session.use(() => {}, { search: true, waitForSet: new Set(["mail", "docs"]) })
  await search()
  renew("mail")
  await search()
  assert.equal(starts(), 1)
  renew("mail", { rotate: true })
  await search()
  await search()
  assert.equal(starts(), 2, "the new token can belong to another account with other tools")
})

test("a changed refresh token counts when the sign-in does not name its server", async t => {
  const { saved, save, read, renew, starts } = fixture(t)
  delete saved.mail.server_name
  save()
  await read("mail")
  renew("mail", { rotate: true })
  assert.equal((await read("mail")).content[0].text, "mail-2")
  assert.equal(starts(), 2)
})

test("a read never uses the sign-in from before its refresh token changed", async t => {
  const { read, renew, starts } = fixture(t)
  assert.equal((await read("mail")).content[0].text, "mail-1")
  renew("mail", { rotate: true })
  assert.equal((await read("mail")).content[0].text, "mail-2", "the new token can belong to another account")
  await read("mail")
  await read("docs")
  assert.equal(starts(), 2)
})

for (const [change, edit] of Object.entries({
  "an added sign-in": ({ saved }) => { saved.notes = signIn("notes") },
  "a removed sign-in": ({ saved }) => { delete saved.mail },
  "a replaced sign-in": ({ saved }) => { saved.mail = { ...signIn("mail"), client_id: "other" } },
  "a changed config.toml": ({ at }) => writeFileSync(at("config.toml"), 'mcp_oauth_credentials_store = "file"\n# changed\n'),
  "another ChatGPT account": ({ at }) => writeFileSync(at("auth.json"), account("someone else", 1)),
})) {
  test(`${change} starts a new connection`, async t => {
    const home = fixture(t)
    await home.read("docs")
    edit(home)
    home.save()
    await home.read("docs")
    assert.equal(home.starts(), 2)
  })
}

test("a renewed ChatGPT token keeps the connection", async t => {
  const { at, read, starts } = fixture(t)
  await read("docs")
  writeFileSync(at("auth.json"), account("me", 2))
  await read("docs")
  assert.equal(starts(), 1)
})

test("a token another process replaced is refused once, and the next read starts a new connection", async t => {
  const { at, read, renew, starts } = fixture(t)
  await read("mail")
  renew("mail")
  writeFileSync(at("revoked"), "mail-1")
  assert.equal((await read("mail")).isError, true)
  await read("docs")
  assert.equal(starts(), 1, "the other server keeps its connection")
  assert.equal((await read("mail")).content[0].text, "mail-2")
  assert.equal(starts(), 2)
})

test("a call Codex rejects also starts a new connection once the token changed", async t => {
  const { at, call, read, renew, starts, calls } = fixture(t)
  writeFileSync(at("revoked"), "mail-1")
  await assert.rejects(call("reject")("mail"))
  renew("mail")
  assert.equal((await read("mail")).content[0].text, "mail-2")
  assert.equal(starts(), 2)
  assert.deepEqual(calls(), ["mail.reject mail-1", "mail.read mail-2"])
})

test("a failed call before a working one does not count when the token is renewed", async t => {
  const { call, read, renew, starts } = fixture(t)
  await call("invalid")("mail")
  await read("mail")
  renew("mail")
  await read("mail")
  assert.equal(starts(), 1)
})

test("a refused sign-in that nobody renewed does not restart the connection", async t => {
  const { at, read, renew, starts } = fixture(t)
  writeFileSync(at("revoked"), "mail-1")
  for (let i = 0; i < 3; i++) assert.equal((await read("mail")).isError, true)
  renew("docs")
  await read("mail")
  assert.equal(starts(), 1)
})

test("a server that needed a sign-in starts again once its token changes", async t => {
  const { at, session, renew, starts } = fixture(t)
  writeFileSync(at("revoked"), "startup")
  const search = () => session.use(rows => rows.map(row => row.runtimeStatus), { search: true, waitForSet: new Set(["mail", "docs"]) })
  await search()
  await search()
  assert.equal(starts(), 1)
  rmSync(at("revoked"))
  renew("mail")
  assert.deepEqual(await search(), ["connected", "connected"])
  assert.equal(starts(), 2)
})

test("a write uses the saved sign-in of its own server, and a refused write is never sent again", async t => {
  const { at, read, write, renew, starts, calls } = fixture(t)
  await read("mail")
  renew("mail", { rotate: true })
  writeFileSync(at("revoked"), "mail-2")
  assert.equal((await write("mail")).isError, true)
  assert.equal(starts(), 2, "the new token can belong to another account")
  renew("mail", { count: 3 })
  await read("mail")
  assert.equal(starts(), 3)
  assert.deepEqual(calls(), ["mail.read mail-1", "mail.save mail-2", "mail.read mail-3"])
})
