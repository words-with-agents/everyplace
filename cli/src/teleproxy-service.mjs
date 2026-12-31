import { randomBytes } from "node:crypto"
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { dirname, isAbsolute, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { parseEnv } from "node:util"
import { createFile } from "./files.mjs"
import { installService, serviceStatus, systemdQuote, uninstallService, xml } from "./service.mjs"

const shellQuote = text => `'${text.replace(/'/g, `'\\''`)}'`

function systemd({ description, argv, path, type, optionalEnv }) {
  return `[Unit]
Description=${description}
After=network-online.target

[Service]
Type=${type}
ExecStart=${argv.map(arg => systemdQuote(arg.replace(/\$/g, "$$$$"))).join(" ")}
Environment=${systemdQuote(`PATH=${path}`)}
${optionalEnv ? `EnvironmentFile=-${optionalEnv.replace(/%/g, "%%")}\n` : ""}UMask=0077
NoNewPrivileges=yes
${type === "simple" ? "Restart=on-failure\nRestartSec=5\n\n[Install]\nWantedBy=default.target\n" : ""}`
}

const timer = `[Unit]
Description=Check T3 for recent quota failures

[Timer]
OnActiveSec=20s
OnUnitInactiveSec=20s
AccuracySec=5s

[Install]
WantedBy=timers.target
`

function launchd({ label, argv, path, log, every }) {
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${label}</string>
  <key>ProgramArguments</key>
  <array>
${argv.map(arg => `    <string>${xml(arg)}</string>`).join("\n")}
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key>
    <string>${xml(path)}</string>
  </dict>
${every ? `  <key>StartInterval</key>\n  <integer>${every}</integer>` : "  <key>RunAtLoad</key>\n  <true/>\n  <key>KeepAlive</key>\n  <true/>\n  <key>ThrottleInterval</key>\n  <integer>5</integer>"}
  <key>Umask</key>
  <integer>63</integer>
  <key>StandardOutPath</key>
  <string>/dev/null</string>
  <key>StandardErrorPath</key>
  <string>${xml(log)}</string>
</dict>
</plist>
`
}

const settingsFile = (home, xdgConfig) => join(xdgConfig || join(home, ".config"), "everyplace", "teleproxy-pool.env")

/** The folder an installed pool serves. Its service reads the settings file, so the launcher belongs in that folder. */
export function installedPoolDir({ home, xdgConfig }) {
  const file = settingsFile(home, xdgConfig)
  const dir = existsSync(file) ? parseEnv(readFileSync(file, "utf8")).TELEPROXY_POOL_DIR : undefined
  if (!dir) return undefined
  if (!isAbsolute(dir)) throw new Error(`TELEPROXY_POOL_DIR in ${file} must be an absolute path, not ${dir}.`)
  return resolve(dir)
}

/** The folder the service commands act on: the one the settings file names, else the shell's or the default. */
export function servicePoolDir({ action, home, xdgConfig, requested, fallback }) {
  const installed = installedPoolDir({ home, xdgConfig })
  if (action === "install" && installed && requested && resolve(requested) !== installed) throw new Error(`teleproxy-pool.env already runs the pool in ${installed}. Change TELEPROXY_POOL_DIR there to move it.`)
  return installed ?? fallback
}

/**
 * The files that run this computer's Claude pool and resume T3 threads after a usage limit, for one
 * platform. Both run the Everyplace CLI itself, so a computer's Teleproxy is the CLI it has installed.
 * Pure: nothing is written or run.
 */
export function teleproxyFiles({ platform, home, xdgConfig, execPath, script, poolDir, path }) {
  const envFile = settingsFile(home, xdgConfig)
  const config = dirname(envFile)
  const bin = join(dirname(poolDir), "teleproxy", "bin")
  const node = [execPath, `--env-file=${envFile}`, script, "teleproxy"]
  const servicePath = [bin, ...path.split(":")].filter((dir, i, all) => dir && all.indexOf(dir) === i).join(":")
  const shared = {
    envFile,
    // T3 recovery asks the pool through this name.
    shim: { file: join(bin, "teleproxy-pilot"), content: `#!/bin/sh\nexec ${[execPath, script, "teleproxy"].map(shellQuote).join(" ")} "$@"\n` },
  }
  if (platform === "linux") {
    const dir = join(xdgConfig || join(home, ".config"), "systemd", "user")
    const unit = name => ({ platform, unit: name, file: join(dir, name) })
    return {
      ...shared,
      pool: { ...unit("everyplace-teleproxy-pool.service"), content: systemd({ description: "Everyplace Teleproxy subscription pool", argv: [...node, "serve"], path: servicePath, type: "simple" }) },
      recovery: { ...unit("everyplace-t3-recovery.timer"), content: timer },
      recoveryJob: { file: join(dir, "everyplace-t3-recovery.service"), content: systemd({ description: "Continue T3 threads after a confirmed usage limit", argv: [...node, "t3-recover"], path: servicePath, type: "oneshot", optionalEnv: join(config, "t3-recovery.env") }) },
    }
  }
  if (platform === "darwin") {
    const agent = (name, argv, every) => {
      const label = `dev.everyplace.${name}`
      return { platform, label, file: join(home, "Library", "LaunchAgents", `${label}.plist`), content: launchd({ label, argv, path: servicePath, every, log: join(home, "Library", "Logs", `everyplace-${name}.log`) }) }
    }
    return { ...shared, pool: agent("teleproxy-pool", [...node, "serve"]), recovery: agent("t3-recovery", [...node, "t3-recover"], 20) }
  }
  throw new Error("The background service supports Linux (systemd) and macOS (launchd).")
}

/** `everyplace teleproxy service install|uninstall|status`. */
export function teleproxyService(action, { poolDir, dryRun }, { where, env, log, platform = process.platform, run, uid, execPath = process.execPath }) {
  if (!["install", "uninstall", "status"].includes(action)) throw new Error("Use everyplace teleproxy service install, uninstall or status.")
  const script = realpathSync(join(dirname(fileURLToPath(import.meta.url)), "..", "bin", "everyplace.mjs"))
  const files = teleproxyFiles({
    platform, home: where.home, xdgConfig: env.XDG_CONFIG_HOME, execPath, script, poolDir,
    path: [dirname(execPath), env.PATH ?? ""].join(":"),
  })
  const services = [files.pool, files.recovery]
  if (dryRun) {
    for (const def of [...services, files.recoveryJob, files.shim].filter(Boolean)) log(`# ${def.file}\n${def.content}`)
    return 0
  }
  const deps = { run, uid, log }
  if (action === "status") return Math.max(...services.map(def => serviceStatus(def, deps)))
  if (action === "uninstall") {
    for (const def of services) uninstallService(def, deps)
    if (files.recoveryJob) rmSync(files.recoveryJob.file, { force: true })
    rmSync(files.shim.file, { force: true })
    return 0
  }
  if (!existsSync(files.envFile)) {
    mkdirSync(dirname(files.envFile), { recursive: true, mode: 0o700 })
    // The token guards the loopback listener. Port 0 keeps this pool off the port another proxy may hold.
    createFile(files.envFile, `TELEPROXY_POOL_DIR=${poolDir}\nTELEPROXY_PORT=0\nTELEPROXY_CLIENT_TOKEN=${randomBytes(32).toString("hex")}\nTELEPROXY_CLAUDE_USAGE=1\n`)
    log(`Wrote ${files.envFile}.`)
  }
  mkdirSync(poolDir, { recursive: true, mode: 0o700 })
  mkdirSync(dirname(files.shim.file), { recursive: true })
  writeFileSync(files.shim.file, files.shim.content)
  chmodSync(files.shim.file, 0o755)
  if (files.recoveryJob) {
    mkdirSync(dirname(files.recoveryJob.file), { recursive: true })
    writeFileSync(files.recoveryJob.file, files.recoveryJob.content)
  }
  for (const def of services) installService(def, deps)
  return 0
}
