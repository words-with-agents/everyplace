// `everyplace gateway launcher`: one executable every profile's MCP entry points at, so all profiles run
// the same installed release. It runs absolute paths fixed when it was written, never a name looked up on
// PATH, and clears NODE_OPTIONS, so neither its arguments nor its environment can choose another program.
import { lstatSync, mkdirSync, readFileSync, realpathSync, statSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { insideCheckout } from "./connection-setup.mjs"
import { writeFile } from "./files.mjs"

const MARK = "# Written by everyplace gateway launcher. Run that command again to update it."
const quote = text => `'${text.replaceAll("'", `'\\''`)}'`

const othersCanWrite = stat => (stat.mode & 0o022) !== 0

/**
 * Logs one warning for each pinned path someone else could change. These are warnings, not refusals,
 * so a launcher still installs from a checkout or a shared Node.
 */
function warnLoosePaths(node, cli, log) {
  for (const path of [node, dirname(node)]) {
    const stat = statSync(path)
    if ((stat.uid !== process.getuid() && stat.uid !== 0) || othersCanWrite(stat))
      log(`Warning: ${path} can be changed by another user. Install Node where only you or root can change it, then run this command again.`)
  }
  if (insideCheckout(dirname(cli)))
    log(`Warning: ${cli} is inside a git checkout, so a checkout or pull changes what the launcher runs. Run this command from an installed release.`)
}

export function installLauncher(data, log) {
  const bin = join(data, "bin")
  const file = join(bin, "gateway")
  const node = realpathSync(process.execPath)
  const cli = realpathSync(join(dirname(fileURLToPath(import.meta.url)), "..", "bin", "everyplace.mjs"))
  const text = `#!/bin/sh\n${MARK}\nunset NODE_OPTIONS\nexec ${quote(node)} ${quote(cli)} gateway "$@"\n`
  warnLoosePaths(node, cli, log)
  const binStat = statSync(bin, { throwIfNoEntry: false })
  if (!binStat) mkdirSync(bin, { recursive: true, mode: 0o700 })
  else if (othersCanWrite(binStat)) log(`Warning: ${bin} can be changed by other users. Run chmod go-w on it.`)
  const stat = lstatSync(file, { throwIfNoEntry: false })
  if (stat && (!stat.isFile() || readFileSync(file, "utf8").split("\n")[1] !== MARK))
    throw new Error(`${file} was not written by everyplace gateway launcher. Move it away, then run the command again.`)
  if (stat && (stat.mode & 0o777) === 0o700 && readFileSync(file, "utf8") === text) {
    log(`The gateway launcher is current: ${file}`)
    return 0
  }
  writeFile(file, text, 0o700)
  log(`Installed the gateway launcher: ${file}\nPoint each profile's MCP entry at it with its own --codex-home and grants.`)
  return 0
}
