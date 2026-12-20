/**
 * A shadow home shares Codex sessions, configuration and skills with the
 * main home. The shadow account and model cache remain private. Never
 * overwrite an existing regular file or alias the two account directories.
 */
import { homedir } from "node:os"
import { join, resolve } from "node:path"
import { codexMarketplaceArg, linkSharedHome } from "./codex-shadow.js"
import { string, type InspectOptions } from "./shared.js"
import type { CodexLaunch } from "./codex-rpc.js"

export { linkSharedHome }

export async function codexLaunch(options: InspectOptions): Promise<CodexLaunch> {
  const { environment, settings, signal } = options
  signal?.throwIfAborted()
  const base = environment.HOME || homedir()
  const expand = (path: string) => resolve(path === "~" ? base : path.startsWith("~/") ? join(base, path.slice(2)) : path)
  const home = string(settings.homePath)?.trim()
  const shadow = string(settings.shadowHomePath)?.trim()
  const args = [...options.args ?? []]
  if (shadow) {
    const target = expand(shadow)
    await linkSharedHome(expand(home || environment.CODEX_HOME || join(base, ".codex")), target)
    args.unshift("-c", codexMarketplaceArg(target))
  }
  const path = shadow || home
  return {
    command: options.command ?? string(settings.binaryPath) ?? "codex", args, signal,
    environment: path ? { ...environment, CODEX_HOME: expand(path) } : environment,
  }
}
