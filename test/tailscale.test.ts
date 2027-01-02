import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { once } from "node:events"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, test, type TestContext } from "node:test"

const cli = new URL("../cli/bin/everyplace.mjs", import.meta.url)
const peer = { ID: "desk", DNSName: "desk.example.ts.net.", TailscaleIPs: ["100.64.0.2"], Online: true }
const status = {
  Self: { PublicKey: "here" },
  Peer: {
    self: { ...peer, PublicKey: "here", DNSName: "self." },
    asleep: { ...peer, ID: "offline", Online: false, DNSName: "asleep." },
    invalid: { ...peer, ID: "invalid", TailscaleIPs: ["-oInvalid"], DNSName: "invalid." },
    laptop: { ID: "lap", HostName: "MacBook Air", TailscaleIPs: ["100.64.0.1"], Online: true },
    desk: peer,
    unnamed: { ID: "unnamed", HostName: "100.64.0.3", TailscaleIPs: ["100.64.0.3"], Online: true },
  },
}

async function execChild(args: string[], options: { cwd: string; env: Record<string, string>; input?: string }) {
  const child = spawn(process.execPath, args, {
    cwd: options.cwd,
    env: options.env,
    stdio: [options.input !== undefined ? "pipe" : "ignore", "pipe", "pipe"],
    timeout: 10_000,
  })
  let stdout = ""
  let stderr = ""
  child.stdout.setEncoding("utf8")
  child.stderr.setEncoding("utf8")
  child.stdout.on("data", chunk => { stdout += chunk })
  child.stderr.on("data", chunk => { stderr += chunk })
  if (options.input !== undefined && child.stdin) {
    child.stdin.on("error", () => {})
    child.stdin.end(options.input)
  }
  const [status] = await once(child, "close")
  return { status, stdout, stderr }
}

function fixture(t: TestContext) {
  const cwd = mkdtempSync(join(tmpdir(), "everyplace-tail-"))
  t.after(() => rmSync(cwd, { recursive: true, force: true }))
  const env = {
    PATH: "",
    STATUS: JSON.stringify(status),
    EVERYPLACE_HOME: join(cwd, "local"),
    EVERYPLACE_TEST_HOME: cwd,
    EVERYPLACE_TAILSCALE: join(cwd, "tailscale.mjs"),
    EVERYPLACE_SSH: join(cwd, "ssh.mjs"),
  }
  writeFileSync(env.EVERYPLACE_TAILSCALE, `
    import { existsSync, writeFileSync } from "node:fs"
    if (process.argv.slice(2).join(" ") !== "status --json") process.exit(1)
    console.log(existsSync("seen") ? process.env.NEXT : process.env.STATUS)
    if (process.env.NEXT) writeFileSync("seen", "")
  `)
  // Run the real peer CLI with a fake device API. PATH is empty and fetch never leaves this process.
  writeFileSync(env.EVERYPLACE_SSH, `
    import { writeFileSync } from "node:fs"
    writeFileSync("args", JSON.stringify(process.argv.slice(2)))
    if (process.env.DENIED) {
      console.error("device-secret-1")
      process.exit(255)
    }
    process.env.EVERYPLACE_HOME = "remote"
    globalThis.fetch = async (url, init) => {
      if (url.pathname === "/api/device/pair" && JSON.parse(init.body).deviceCode === "device-secret-1")
        return Response.json({ token: "peer-token", workspaceName: "Personal", workspaceId: "w", machineId: "m" })
      if (url.pathname === "/api/device/sync" && init.headers.authorization === "Bearer peer-token")
        return Response.json({ revision: 1, items: [{ kind: "instruction", name: "notes.md", body: "hello" }] })
      throw new Error("unexpected request")
    }
    process.argv = [process.execPath, "everyplace", ...process.argv.at(-1).split(" everyplace ")[1].split(" ")]
    await import(${JSON.stringify(cli.href)})
  `)
  // This computer asks Everyplace for the device request; the approval page must be on the same site.
  writeFileSync(join(cwd, "local.mjs"), `
    import { writeFileSync } from "node:fs"
    globalThis.fetch = async (url, init) => {
      if (url.pathname !== "/api/auth/device/code") throw new Error("unexpected request")
      writeFileSync("request", init.body)
      return Response.json({ device_code: "device-secret-1", user_code: "ABCD2345", verification_uri_complete: "https://everyplace.dev/device?user_code=ABCD2345", expires_in: 600, interval: 3 })
    }
    await import(${JSON.stringify(cli.href)})
  `)
  const run = (input: string, extra: Record<string, string> = {}, args: string[] = []) =>
    execChild(["local.mjs", "pair", "--tailscale", ...args], { cwd, env: { ...env, ...extra }, input })
  return { cwd, run, env }
}

describe("tailscale", { concurrency: 6 }, () => {
test("lists online Tailscale peers, shows the approval page and pairs only the selected one over trusted SSH with the device code on stdin", async (t) => {
  const { cwd, run } = fixture(t)
  const { stdout, stderr, status } = await run("2\n")
  assert.equal(status, 0, stderr)
  assert.match(stdout, /1\. MacBook Air\n +2\. desk/)
  assert.match(stdout, /Open https:\/\/everyplace\.dev\/device\?user_code=ABCD2345 and approve desk\.[\s\S]*ABCD-2345/)
  assert.doesNotMatch(stdout + stderr, /self|asleep|invalid|device-secret|peer-token|100\.64/)
  const args: string[] = JSON.parse(readFileSync(join(cwd, "args"), "utf8"))
  assert.ok(args.includes("StrictHostKeyChecking=yes") && args.includes("BatchMode=yes"))
  for (const option of ["ConnectTimeout=10", "StdinNull=no", "ForwardAgent=no", "ClearAllForwardings=yes"]) assert.ok(args.includes(option), option)
  assert.ok(args.includes("-T"))
  assert.ok(args.includes("-x"))
  assert.deepEqual(args.slice(args.indexOf("-S"), args.indexOf("-S") + 2), ["-S", "none"])
  assert.equal(args.at(-2), "100.64.0.2")
  assert.match(args.at(-1)!, /^npx --yes --allow-remote=root --package=https:\/\/everyplace\.dev\/everyplace\.tgz everyplace pair --device-code-stdin /)
  assert.doesNotMatch(args.join(" "), /device-secret|peer-token/)
  assert.equal(readFileSync(join(cwd, "remote/workspace/instructions/notes.md"), "utf8"), "hello")
  assert.ok(!existsSync(join(cwd, "local")))
  assert.match((await run("2\n")).stderr, /already paired/)
})

test("a skills-only pairing over Tailscale tells the approval page", async (t) => {
  const { cwd, run } = fixture(t)
  await run("2\n", {}, ["--skills-only"])
  assert.deepEqual(JSON.parse(readFileSync(join(cwd, "request"), "utf8")), { client_id: "everyplace-cli", scope: "skills-only" })
})

test("cancel, unknown selection and a reassigned IP never reach SSH", async (t) => {
  const { cwd, run } = fixture(t)
  assert.equal((await run("\n")).status, 0)
  assert.equal((await run("other-host\n")).status, 1)
  const NEXT = JSON.stringify({ Peer: { desk: { ...peer, ID: "different" } } })
  assert.match((await run("2\n", { NEXT })).stderr, /no longer available/)
  assert.ok(!existsSync(join(cwd, "args")))
})

test("no peers or a signed-out Tailscale give a next step without contacting a computer", async (t) => {
  const { cwd, run } = fixture(t)
  assert.match((await run("", { STATUS: "{}" })).stderr, /No other computers are online/)
  assert.match((await run("", { STATUS: JSON.stringify({ BackendState: "NeedsLogin" }) })).stderr, /sign in/)
  assert.ok(!existsSync(join(cwd, "args")))
})

test("an SSH refusal suggests pairing locally without echoing remote output", async (t) => {
  const { run } = fixture(t)
  const result = await run("2\n", { DENIED: "1" })
  assert.equal(result.status, 1)
  assert.match(result.stderr, /SSH.*everyplace pair/)
  assert.doesNotMatch(result.stdout + result.stderr, /device-secret/)
})

test("a remote conflict reports that the machine paired but kept local work", async (t) => {
  const { cwd, run } = fixture(t)
  const instructions = join(cwd, "remote", "workspace", "instructions")
  mkdirSync(instructions, { recursive: true })
  writeFileSync(join(instructions, "notes.md"), "mine")
  const result = await run("2\n")
  assert.equal(result.status, 2, result.stderr)
  assert.match(result.stdout, /kept local changes/)
  assert.equal(readFileSync(join(instructions, "notes.md"), "utf8"), "mine")
})

test("discovery requires both opt-ins and sends only bounded, anonymized peer records", async (t) => {
  const { cwd, run, env } = fixture(t)
  mkdirSync(env.EVERYPLACE_HOME)
  writeFileSync(join(env.EVERYPLACE_HOME, "config.json"), JSON.stringify({ token: "local-token", server: "https://example.test" }))
  writeFileSync(join(cwd, "sync.mjs"), `
    globalThis.fetch = async (url, init) => {
      if (init.headers.authorization !== "Bearer local-token") throw new Error("Missing token")
      if (url.pathname === "/api/device/sync") return Response.json({ revision: 1, items: [], discoveryId: process.env.ENABLED })
      if (url.pathname !== "/api/device/tailscale") throw new Error("Unexpected route")
      console.log("tailscale:" + init.body)
      return Response.json({ shared: true })
    }
    await import(${JSON.stringify(cli.href)})
  `)
  async function sync(enabled: boolean, local: boolean, snapshot: unknown = status) {
    const result = await execChild(["sync.mjs", "sync", ...(local ? ["--tailscale"] : [])], {
      cwd, env: { ...env, STATUS: JSON.stringify(snapshot), ENABLED: enabled ? "ts_abc" : "" },
    })
    assert.equal(result.status, 0, result.stderr)
    return result.stdout.split("\n").filter(line => line.startsWith("tailscale:")).map(line => line.slice("tailscale:".length)).join("\n")
  }
  assert.equal(await sync(true, false), "")
  assert.equal(await sync(false, true), "")
  const report = await sync(true, true)
  assert.doesNotMatch(report, /100\.64|example\.ts|self|invalid|local-token/)
  const { peers, discoveryId } = JSON.parse(report)
  assert.equal(discoveryId, "ts_abc")
  assert.deepEqual(peers.map(({ name, online }: any) => [name, online]), [["MacBook Air", true], ["desk", true], ["asleep", false]])
  assert.match(peers[0].id, /^[a-f0-9]{32}$/)
  assert.equal(JSON.parse(await sync(true, true, { Peer: Object.fromEntries(Array.from({ length: 110 }, (_, i) => [i, { ...peer, ID: String(i) }])) })).peers.length, 100)
  assert.match(await sync(true, true, { BackendState: "NeedsLogin" }), /"peers":null/)
  const args = ["--peer", peers[0].id]
  assert.equal((await run("no\n", {}, args)).status, 0)
  assert.equal((await run("yes\n", {}, ["--peer", peers[2].id])).status, 1)
  assert.ok(!existsSync(join(cwd, "args")))
  const confirmed = await run("yes\n", {}, args)
  assert.equal(confirmed.status, 0, confirmed.stderr)
  assert.match(confirmed.stdout, /Trust MacBook Air with this profile/)
  assert.doesNotMatch(confirmed.stdout, /100\.64|device-secret|local-token/)
  assert.equal(JSON.parse(readFileSync(join(cwd, "args"), "utf8")).at(-2), "100.64.0.1")
})
})
