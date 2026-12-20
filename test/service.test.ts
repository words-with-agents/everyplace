import assert from "node:assert/strict"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test, type TestContext } from "node:test"
// @ts-expect-error plain JavaScript package
import { launchdPlist, serviceFile, systemdUnit } from "../cli/src/service.mjs"
// @ts-expect-error plain JavaScript package
import { installedPoolDir, servicePoolDir, teleproxyFiles } from "../cli/src/teleproxy-service.mjs"
// @ts-expect-error plain JavaScript package
import { machineSetup } from "../cli/src/setup.mjs"
// @ts-expect-error plain JavaScript package
import { main } from "../cli/src/main.mjs"

const base = { home: "/home/u", name: "personal", execPath: "/opt/node/bin/node", script: "/opt/ep/bin/everyplace.mjs", data: "/home/u/profiles/Personal/data", interval: 90, adopt: [] as string[], path: "/opt/node/bin:/usr/bin" }

test("linux unit runs the CLI directly with the data folder and adopted folders", () => {
  const out = serviceFile({ ...base, platform: "linux", adopt: ["/home/u/skills dir", "/home/u/store"] })
  assert.equal(out.file, "/home/u/.config/systemd/user/everyplace-personal.service")
  assert.equal(out.unit, "everyplace-personal.service")
  assert.match(out.content, /^ExecStart=\/opt\/node\/bin\/node \/opt\/ep\/bin\/everyplace\.mjs sync --watch --interval 90 --adopt-links-from "\/home\/u\/skills dir" --adopt-links-from \/home\/u\/store$/m)
  assert.match(out.content, /^Environment=EVERYPLACE_HOME=\/home\/u\/profiles\/Personal\/data$/m)
  assert.match(out.content, /^Restart=on-failure\nRestartSec=90s$/m)
  assert.doesNotMatch(out.content, /\bHOME=\/home\/u$/m)
})

test("a profile home sets HOME, and specifiers and variables are escaped in the unit", () => {
  const out = serviceFile({ ...base, platform: "linux", xdgConfig: "/cfg", serviceHome: "/p/h%o$me", adopt: ["/p/h%o$me"] })
  assert.equal(out.file, "/cfg/systemd/user/everyplace-personal.service")
  assert.match(out.content, /^Environment="HOME=\/p\/h%%o\$me"$/m)
  assert.match(out.content, /--adopt-links-from "\/p\/h%%o\$\$me"$/m)
  assert.equal(systemdUnit({ name: "x", argv: ["a b"], env: {} }).includes('ExecStart="a b"'), true)
})

test("macOS agent keeps the launchd settings and escapes xml", () => {
  const out = serviceFile({ ...base, platform: "darwin", adopt: ["/a&b"] })
  assert.equal(out.file, "/home/u/Library/LaunchAgents/dev.everyplace.personal.plist")
  assert.match(out.content, /<key>SuccessfulExit<\/key>\s*<false\/>/)
  assert.match(out.content, /<key>RunAtLoad<\/key>\s*<true\/>/)
  assert.match(out.content, /<key>ThrottleInterval<\/key>\s*<integer>90<\/integer>/)
  assert.match(out.content, /<string>\/a&amp;b<\/string>/)
  assert.match(out.content, /<key>EVERYPLACE_HOME<\/key>\s*<string>\/home\/u\/profiles\/Personal\/data<\/string>/)
  assert.match(out.content, /<array>\s*<string>\/opt\/node\/bin\/node<\/string>\s*<string>\/opt\/ep\/bin\/everyplace\.mjs<\/string>\s*<string>sync<\/string>/)
  assert.equal(serviceFile({ ...base, platform: "darwin", label: "me.example.ep" }).file, "/home/u/Library/LaunchAgents/me.example.ep.plist")
  assert.ok(launchdPlist({ label: "l", argv: ["x"], env: {} }).includes("<string>l</string>"))
  assert.throws(() => serviceFile({ ...base, platform: "win32" }), /Linux/)
})

const ok = { status: 0, stdout: "", stderr: "" }
const fail = (stderr: string) => ({ ...ok, status: 1, stderr })

function setup(t: TestContext, respond: (call: string) => typeof ok = () => ok) {
  const home = mkdtempSync(join(tmpdir(), "everyplace-service-"))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const calls: string[] = []
  const lines: string[] = []
  const run = (command: string, args: string[]) => {
    const call = [command, ...args].join(" ")
    calls.push(call)
    return respond(call)
  }
  const go = (platform: string, ...args: string[]) => main(["service", ...args], {
    env: { EVERYPLACE_TEST_HOME: home, PATH: "/usr/bin" }, log: (line: string) => lines.push(line), service: { platform, run, uid: 501, execPath: "/n/node" },
  })
  return { home, calls, lines, go }
}

test("install writes the unit under the temp home, enables it, and uninstall removes it", async (t) => {
  const { home, calls, go } = setup(t)
  const file = join(home, ".config", "systemd", "user", "everyplace-work.service")
  assert.equal(await go("linux", "install", "--name", "work", "--home", join(home, "p", "home")), 0)
  assert.deepEqual(calls, ["systemctl --user daemon-reload", "systemctl --user enable --now everyplace-work.service"])
  const content = readFileSync(file, "utf8")
  assert.match(content, new RegExp(`EVERYPLACE_HOME=${join(home, ".local", "share", "everyplace")}`))
  assert.match(content, new RegExp(`HOME=${join(home, "p", "home")}`))
  calls.length = 0
  await go("linux", "install", "--name", "work", "--interval", "120")
  assert.ok(calls.includes("systemctl --user restart everyplace-work.service"))
  assert.equal(await go("linux", "status", "--name", "work"), 0)
  calls.length = 0
  assert.equal(await go("linux", "uninstall", "--name", "work"), 0)
  assert.equal(existsSync(file), false)
  assert.deepEqual(calls, ["systemctl --user disable --now everyplace-work.service", "systemctl --user daemon-reload"])
})

test("macOS reinstall waits for the old agent to stop", async (t) => {
  let refusals = 2
  const { calls, go } = setup(t, call => call.startsWith("launchctl bootstrap ") && refusals-- > 0 ? fail("Bootstrap failed: 5: Input/output error") : ok)
  assert.equal(await go("darwin", "install", "--name", "personal"), 0)
  assert.equal(calls.filter(call => call.startsWith("launchctl bootstrap ")).length, 3)
})

test("macOS install enables a disabled agent before bootstrapping it", async (t) => {
  let enabled = false
  const target = "gui/501/dev.everyplace.personal"
  const { home, calls, go } = setup(t, call => {
    if (call === `launchctl bootout ${target}`) return fail("No such process")
    if (call === `launchctl print ${target}`) return fail('Could not find service "dev.everyplace.personal" in domain for user gui: 501')
    if (call === `launchctl enable ${target}`) enabled = true
    if (call.startsWith("launchctl bootstrap ") && !enabled) return fail("Service is disabled")
    return ok
  })
  assert.equal(await go("darwin", "install", "--name", "personal"), 0)
  const file = join(home, "Library", "LaunchAgents", "dev.everyplace.personal.plist")
  assert.deepEqual(calls, [`launchctl bootout ${target}`, `launchctl print ${target}`, `launchctl enable ${target}`, `launchctl bootstrap gui/501 ${file}`])
  assert.equal(existsSync(file), true)
})

test("uninstall preserves the definition when the manager fails to stop the service", async (t) => {
  let stopping = false
  const { home, go, lines } = setup(t, call => stopping && /disable --now|bootout/.test(call) ? fail("Permission denied") : ok)
  for (const [platform, file] of [
    ["linux", join(home, ".config/systemd/user/everyplace-default.service")],
    ["darwin", join(home, "Library/LaunchAgents/dev.everyplace.default.plist")],
  ]) {
    stopping = false
    await go(platform, "install")
    stopping = true
    lines.length = 0
    const before = readFileSync(file, "utf8")
    await assert.rejects(go(platform, "uninstall"), /Permission denied/)
    assert.equal(readFileSync(file, "utf8"), before)
    assert.deepEqual(lines, [])
  }
})

test("uninstall tolerates a confirmed absent service, not an unavailable manager", async (t) => {
  let unavailable = false
  const { go, calls } = setup(t, call => {
    if (unavailable) return fail("Could not connect to manager")
    if (call.startsWith("systemctl --user show")) return { ...ok, status: 1, stdout: "LoadState=not-found\nActiveState=inactive\n" }
    if (call.startsWith("launchctl print")) return fail('Could not find service "dev.everyplace.default" in domain for user gui: 501')
    return fail("Service not found")
  })
  assert.equal(await go("linux", "uninstall"), 0)
  assert.equal(await go("darwin", "uninstall"), 0)
  assert.ok(calls.some(call => call.startsWith("systemctl --user show")))
  assert.ok(calls.includes("launchctl print gui/501/dev.everyplace.default"))
  unavailable = true
  await assert.rejects(go("linux", "uninstall"), /Could not connect/)
  await assert.rejects(go("darwin", "uninstall"), /Could not connect/)
})

test("macOS rejects labels containing path separators without touching other definitions", async (t) => {
  const { home, calls, go } = setup(t)
  mkdirSync(join(home, "Library/LaunchAgents"), { recursive: true })
  const file = join(home, "Library/keep.plist")
  writeFileSync(file, "keep me")
  for (const action of ["install", "status", "uninstall"]) {
    await assert.rejects(go("darwin", action, "--label", "../keep"), /label/)
    assert.equal(readFileSync(file, "utf8"), "keep me")
  }
  assert.deepEqual(calls, [])
})

test("dry run writes nothing and bad input is rejected", async (t) => {
  const { home, calls, lines, go } = setup(t)
  assert.equal(await go("linux", "install", "--dry-run"), 0)
  assert.equal(existsSync(join(home, ".config")), false)
  assert.equal(calls.length, 0)
  assert.match(lines.join("\n"), /everyplace-default\.service/)
  await assert.rejects(go("linux", "install", "--name", "../x"), /Name the service/)
  await assert.rejects(go("linux", "install", "--interval", "1"), /at least 5/)
  await assert.rejects(go("linux", "start"), /service install/)
})

const pool = { home: "/home/u", execPath: "/opt/node/bin/node", script: "/opt/ep/bin/everyplace.mjs", poolDir: "/home/u/.local/share/everyplace/accounts", path: "/opt/node/bin:/usr/bin" }

test("the Claude pool and T3 recovery run the Everyplace CLI on Linux and macOS", () => {
  const linux = teleproxyFiles({ ...pool, platform: "linux" })
  const cli = "/opt/node/bin/node --env-file=/home/u/.config/everyplace/teleproxy-pool.env /opt/ep/bin/everyplace.mjs teleproxy"
  assert.equal(linux.pool.file, "/home/u/.config/systemd/user/everyplace-teleproxy-pool.service")
  assert.ok(linux.pool.content.includes(`ExecStart=${cli} serve\n`))
  assert.match(linux.pool.content, /^Restart=on-failure$/m)
  assert.equal(linux.recovery.unit, "everyplace-t3-recovery.timer")
  assert.match(linux.recovery.content, /^OnUnitInactiveSec=20s$/m)
  assert.ok(linux.recoveryJob.content.includes(`Type=oneshot\nExecStart=${cli} t3-recover\n`))
  assert.match(linux.recoveryJob.content, /^Environment=PATH=\/home\/u\/\.local\/share\/everyplace\/teleproxy\/bin:\/opt\/node\/bin:\/usr\/bin$/m)
  assert.doesNotMatch(linux.recoveryJob.content, /\[Install\]/)
  // A hand-installed unit read this file, so its Codex SSH alias or T3 home must survive the install.
  assert.match(linux.recoveryJob.content, /^EnvironmentFile=-\/home\/u\/\.config\/everyplace\/t3-recovery\.env$/m)
  assert.equal(linux.shim.file, "/home/u/.local/share/everyplace/teleproxy/bin/teleproxy-pilot")
  assert.equal(linux.shim.content, `#!/bin/sh\nexec '/opt/node/bin/node' '/opt/ep/bin/everyplace.mjs' 'teleproxy' "$@"\n`)

  const mac = teleproxyFiles({ ...pool, platform: "darwin" })
  assert.equal(mac.pool.file, "/home/u/Library/LaunchAgents/dev.everyplace.teleproxy-pool.plist")
  assert.match(mac.pool.content, /<key>KeepAlive<\/key>\s*<true\/>/)
  assert.match(mac.pool.content, /<string>teleproxy<\/string>\s*<string>serve<\/string>/)
  assert.equal(mac.recovery.label, "dev.everyplace.t3-recovery")
  assert.match(mac.recovery.content, /<key>StartInterval<\/key>\s*<integer>20<\/integer>/)
  assert.doesNotMatch(mac.recovery.content, /KeepAlive/)
  assert.equal(mac.recoveryJob, undefined)
  assert.throws(() => teleproxyFiles({ ...pool, platform: "win32" }), /Linux \(systemd\) and macOS/)
})

test("a computer reports the Claude accounts signed in to its pool, and nothing without a pool", (t: TestContext) => {
  const home = mkdtempSync(join(tmpdir(), "pool-"))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const env = { TELEPROXY_POOL_DIR: join(home, "accounts") }
  assert.equal("claudeAccounts" in machineSetup(join(home, "store"), home, env, {}), false)
  for (const alias of ["work", "home", "half"]) mkdirSync(join(home, "accounts", "claude", alias), { recursive: true })
  for (const alias of ["work", "home"]) writeFileSync(join(home, "accounts", "claude", alias, "launch.mjs"), "")
  writeFileSync(join(home, "accounts", "claude", "auto.mjs"), "")
  assert.deepEqual(machineSetup(join(home, "store"), home, env, {}).claudeAccounts, ["home", "work"])
})

test("an installed pool keeps the folder its settings file names", (t) => {
  const home = mkdtempSync(join(tmpdir(), "everyplace-pool-"))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  assert.equal(installedPoolDir({ home }), undefined)
  mkdirSync(join(home, ".config", "everyplace"), { recursive: true })
  writeFileSync(join(home, ".config", "everyplace", "teleproxy-pool.env"), "TELEPROXY_POOL_DIR=/srv/pool\nTELEPROXY_PORT=0\n")
  assert.equal(installedPoolDir({ home }), "/srv/pool")
  assert.equal(installedPoolDir({ home, xdgConfig: join(home, "other") }), undefined)
})

test("the service commands follow the folder the settings file names and refuse a different one", (t) => {
  const home = mkdtempSync(join(tmpdir(), "everyplace-pool-"))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const ask = (action: string, requested?: string) => servicePoolDir({ action, home, requested, fallback: "/default" })
  assert.equal(ask("install"), "/default")
  const settings = join(home, ".config", "everyplace", "teleproxy-pool.env")
  mkdirSync(join(home, ".config", "everyplace"), { recursive: true })
  writeFileSync(settings, "TELEPROXY_POOL_DIR=/srv/pool\n")
  for (const action of ["install", "status", "uninstall"]) assert.equal(ask(action), "/srv/pool")
  assert.equal(ask("install", "/srv/./pool/"), "/srv/pool")
  assert.throws(() => ask("install", "/elsewhere"), /already runs the pool in \/srv\/pool/)
  assert.equal(ask("status", "/elsewhere"), "/srv/pool")
  writeFileSync(settings, "TELEPROXY_POOL_DIR=\n")
  assert.equal(ask("install"), "/default")
  writeFileSync(settings, "TELEPROXY_POOL_DIR=accounts\n")
  assert.throws(() => ask("install"), /must be an absolute path/)
})
