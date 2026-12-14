import assert from "node:assert/strict"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test, type TestContext } from "node:test"
// @ts-expect-error plain JavaScript package
import { launchdPlist, serviceFile, systemdUnit } from "../cli/src/service.mjs"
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
  const out = serviceFile({ ...base, platform: "linux", xdgConfig: "/cfg", serviceHome: "/p/h%o$me" })
  assert.equal(out.file, "/cfg/systemd/user/everyplace-personal.service")
  assert.match(out.content, /^Environment="HOME=\/p\/h%%o\$\$me"$/m)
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

function setup(t: TestContext) {
  const home = mkdtempSync(join(tmpdir(), "everyplace-service-"))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const calls: string[] = []
  const lines: string[] = []
  const run = (command: string, args: string[]) => { calls.push([command, ...args].join(" ")); return { status: 0, stdout: "", stderr: "" } }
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

test("macOS install boots out, bootstraps and enables the agent for the user", async (t) => {
  const { home, calls, go } = setup(t)
  mkdirSync(join(home, "Library"), { recursive: true })
  assert.equal(await go("darwin", "install", "--name", "personal"), 0)
  const file = join(home, "Library", "LaunchAgents", "dev.everyplace.personal.plist")
  assert.deepEqual(calls, ["launchctl bootout gui/501/dev.everyplace.personal", `launchctl bootstrap gui/501 ${file}`, "launchctl enable gui/501/dev.everyplace.personal"])
  assert.equal(existsSync(file), true)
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
