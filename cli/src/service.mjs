import { spawnSync } from "node:child_process"
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"

const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/

export function serviceName(name = "default") {
  if (!NAME.test(name)) throw new Error("Name the service with letters, digits, dots, dashes or underscores.")
  return name
}

export function launchdLabel(name, label) {
  const id = label ?? `dev.everyplace.${name}`
  if (!NAME.test(id)) throw new Error("Use only letters, digits, dots, dashes or underscores in the launchd label, starting with a letter or digit.")
  return id
}

// What the watcher runs: the same argv the sync command takes, with no shell in between.
export function syncArgs({ interval = 90, adopt = [] }) {
  return ["sync", "--watch", "--interval", String(interval), ...adopt.flatMap(dir => ["--adopt-links-from", dir])]
}

export function serviceEnvironment({ data, home, path }) {
  return { EVERYPLACE_HOME: data, ...(home ? { HOME: home } : {}), ...(path ? { PATH: path } : {}) }
}

export function systemdQuote(text) {
  if (/^[A-Za-z0-9_@+=:,./-]+$/.test(text)) return text
  return `"${text.replace(/[\\"]/g, "\\$&").replace(/\n/g, "\\n").replace(/\r/g, "\\r").replace(/%/g, "%%")}"`
}

export function systemdUnit({ name, argv, env }) {
  return `[Unit]
Description=Everyplace ${name} sync
After=network-online.target

[Service]
Type=simple
ExecStart=${argv.map(arg => systemdQuote(arg.replace(/\$/g, "$$$$"))).join(" ")}
${Object.entries(env).map(([key, value]) => `Environment=${systemdQuote(`${key}=${value}`)}`).join("\n")}
UMask=0077
Restart=on-failure
RestartSec=90s
StandardOutput=null
StandardError=null

[Install]
WantedBy=default.target
`
}

export const xml = text => text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")

export function launchdPlist({ label, argv, env }) {
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${xml(label)}</string>
  <key>ProgramArguments</key>
  <array>
${argv.map(arg => `    <string>${xml(arg)}</string>`).join("\n")}
  </array>
  <key>EnvironmentVariables</key>
  <dict>
${Object.entries(env).map(([key, value]) => `    <key>${xml(key)}</key>\n    <string>${xml(value)}</string>`).join("\n")}
  </dict>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <dict>
    <key>SuccessfulExit</key>
    <false/>
  </dict>
  <key>ThrottleInterval</key>
  <integer>90</integer>
  <key>Umask</key>
  <integer>63</integer>
  <key>StandardOutPath</key>
  <string>/dev/null</string>
  <key>StandardErrorPath</key>
  <string>/dev/null</string>
</dict>
</plist>
`
}

// Where the definition lives and what it contains, for one platform. Pure: nothing is written or run.
export function serviceFile({ platform, home, xdgConfig, name, label, execPath, script, data, serviceHome, interval, adopt, path }) {
  const argv = [execPath, script, ...syncArgs({ interval, adopt })]
  const env = serviceEnvironment({ data, home: serviceHome, path })
  if (platform === "linux") {
    const unit = `everyplace-${name}.service`
    return { platform, unit, file: join(xdgConfig || join(home, ".config"), "systemd", "user", unit), content: systemdUnit({ name, argv, env }) }
  }
  if (platform === "darwin") {
    const id = launchdLabel(name, label)
    return { platform, label: id, file: join(home, "Library", "LaunchAgents", `${id}.plist`), content: launchdPlist({ label: id, argv, env }) }
  }
  throw new Error("The background service supports Linux (systemd) and macOS (launchd).")
}

export function systemRunner(command, args) {
  const result = spawnSync(command, args, { encoding: "utf8" })
  return { status: result.status ?? 1, stdout: result.stdout ?? "", stderr: result.stderr ?? result.error?.message ?? "" }
}

function requireSuccess(command, args, result) {
  if (result.status !== 0) throw new Error(`${command} ${args.join(" ")} failed${result.stderr ? `: ${result.stderr.trim()}` : ""}`)
}

function must(run, command, args) {
  requireSuccess(command, args, run(command, args))
}

const domain = uid => `gui/${uid}`

function bootout(run, uid, label) {
  const target = `${domain(uid)}/${label}`
  const args = ["bootout", target]
  const result = run("launchctl", args)
  if (result.status === 0) return
  const lookup = run("launchctl", ["print", target])
  const missing = `Could not find service "${label}" in domain `
  if (lookup.status !== 0 && lookup.stderr.split("\n").some(line => line.startsWith(missing))) return
  requireSuccess("launchctl", args, result)
}

// bootout returns while a long-running agent is still stopping, and launchd then refuses the new copy with error 5.
function bootstrap(run, uid, file) {
  const args = ["bootstrap", domain(uid), file]
  for (let attempt = 0; ; attempt++) {
    const result = run("launchctl", args)
    if (result.status === 0) return
    if (attempt === 20 || !result.stderr?.includes("Input/output error")) requireSuccess("launchctl", args, result)
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 500)
  }
}

export function installService(def, { run = systemRunner, uid = process.getuid?.(), log = console.log } = {}) {
  const previous = existsSync(def.file) ? readFileSync(def.file, "utf8") : null
  mkdirSync(dirname(def.file), { recursive: true })
  writeFileSync(def.file, def.content)
  if (def.platform === "linux") {
    must(run, "systemctl", ["--user", "daemon-reload"])
    must(run, "systemctl", ["--user", "enable", "--now", def.unit])
    if (previous !== null && previous !== def.content) must(run, "systemctl", ["--user", "restart", def.unit])
  } else {
    // A loaded agent keeps its old definition until it is booted out.
    bootout(run, uid, def.label)
    must(run, "launchctl", ["enable", `${domain(uid)}/${def.label}`])
    bootstrap(run, uid, def.file)
  }
  log(`Installed ${def.file} and started it.`)
  return 0
}

export function uninstallService(def, { run = systemRunner, uid = process.getuid?.(), log = console.log } = {}) {
  const existed = existsSync(def.file)
  if (def.platform === "linux") {
    const args = ["--user", "disable", "--now", def.unit]
    const result = run("systemctl", args)
    if (result.status !== 0) {
      const state = existed ? [] : run("systemctl", ["--user", "show", "--property=LoadState,ActiveState", def.unit]).stdout.split("\n")
      if (!state.includes("LoadState=not-found") || !state.includes("ActiveState=inactive")) requireSuccess("systemctl", args, result)
    }
  } else {
    bootout(run, uid, def.label)
  }
  rmSync(def.file, { force: true })
  if (def.platform === "linux" && existed) must(run, "systemctl", ["--user", "daemon-reload"])
  log(existed ? `Stopped and removed ${def.file}.` : `No service file at ${def.file}.`)
  return 0
}

export function serviceStatus(def, { run = systemRunner, uid = process.getuid?.(), log = console.log } = {}) {
  const installed = existsSync(def.file)
  const result = def.platform === "linux"
    ? run("systemctl", ["--user", "is-active", def.unit])
    : run("launchctl", ["print", `${domain(uid)}/${def.label}`])
  const active = result.status === 0
  const state = def.platform === "linux" ? (active ? "active" : "not active") : (active ? "loaded" : "not loaded")
  log(`${def.file}: ${installed ? "installed" : "not installed"}, ${state}`)
  return installed && active ? 0 : 1
}

export function service(action, values, { where, env, log, platform = process.platform, run, uid, execPath = process.execPath }) {
  if (!["install", "uninstall", "status"].includes(action)) throw new Error("Use everyplace service install, uninstall or status.")
  const name = serviceName(values.name)
  const interval = Number(values.interval ?? 90)
  if (!Number.isInteger(interval) || interval < 5) throw new Error("Specify an interval of at least 5 seconds.")
  const script = realpathSync(join(dirname(fileURLToPath(import.meta.url)), "..", "bin", "everyplace.mjs"))
  const path = [dirname(execPath), ...(env.PATH ?? "").split(":")].filter((dir, i, all) => dir && all.indexOf(dir) === i).join(":")
  const def = serviceFile({
    platform, home: where.home, xdgConfig: env.XDG_CONFIG_HOME, name, label: values.label, execPath, script, path, interval,
    data: resolve(values.data ?? where.data), serviceHome: values.home && resolve(values.home), adopt: (values["adopt-links-from"] ?? []).map(dir => resolve(dir)),
  })
  if (values["dry-run"]) {
    log(`# ${def.file}\n${def.content}`)
    return 0
  }
  const deps = { run, uid, log }
  return { install: installService, uninstall: uninstallService, status: serviceStatus }[action](def, deps)
}
