import { HOSTED_ORIGIN, isHostedOrigin } from "../../shared/origin.ts"
import { viewPath } from "../../shared/workspace-routes.ts"

const tasks = {
  "create-organization": ["home", "Ask me for a name before creating an Everyplace organization to share skills"],
  pair: ["computers", "Pair this computer"],
  primary: ["computers", "Make this computer primary"],
  "clear-primary": ["computers", "Unset this computer only if it is still primary"],
  unpair: ["computers", "Unpair this computer without deleting local files"],
  tailscale: ["computers", "Explain what peer details will be shared and enable Tailscale discovery"],
  disconnect: ["computers", "Stop sharing Tailscale peers without unpairing this computer"],
  skill: ["add-skill", "Help me write a skill"],
  "draw-design": ["skills", "Draw this design with the design-sheet skill from Everyplace and save the sheet with it"],
  "fix-design": ["skills", "Draw this design with the design-sheet skill from Everyplace, correct what it lists under Failed, then save the design with a new sheet"],
  import: ["add-skill", "Ask me for the source and preview the skill to import"],
  refresh: ["skills", "Compare this skill with its source and show me the changes"],
  script: ["scripts", "Prepare a script without running it"],
  instruction: ["instructions", "Draft instructions for all paired computers"],
  connection: ["connections", "Help me connect an app without sharing credentials"],
  config: ["connections", "Prepare my agent’s MCP configuration without posting private URLs in chat"],
  edit: ["home", "Ask what to change in the published item and keep its source"],
  remove: ["home", "Remove this item from the profile and all paired computers"],
  usage: ["usage", "Summarize frequent skills, slow calls and errors by computer from shared usage"],
  doctor: ["doctor", "Review skill sources, model routes, instructions and MCP setup across paired computers, and suggest fixes without editing files"],
  feedback: ["feedback", "Help me draft feedback for Everyplace without personal data or secrets"],
} as const

export interface PromptContext {
  action: keyof typeof tasks
  workspace?: { id: string }
  item?: { id: string; kind: "skill" | "connection" | "script" | "instruction"; version: number }
  machineId?: string
  appId?: string
  skillsOnly?: boolean
  tailscale?: boolean
  peerId?: string
}

const pages = { skill: "skills", script: "scripts", instruction: "instructions", connection: "connections" } as const

export function resolvePromptItemId(
  workspace: { id: string; items: readonly Pick<NonNullable<PromptContext["item"]>, "id" | "kind">[] } | null,
  workspaceQuery: unknown,
  itemQuery: unknown,
  view: string,
) {
  if (itemQuery === undefined) return undefined
  if (workspace && workspace.id === workspaceQuery && typeof itemQuery === "string") {
    return workspace.items.find(item => item.id === itemQuery && pages[item.kind] === view)?.id ?? ""
  }
  return ""
}

export function supportsTailscalePairing(origin: string) {
  return isHostedOrigin(origin)
}

/** Tailscale pairs another computer over SSH, so it opens first only once a paired computer reports peers to choose from. */
export function firstPairingMethod(origin: string, hasPeers: boolean) {
  return supportsTailscalePairing(origin) && hasPeers ? "tailscale" : "local"
}

export const cliPrefix = (origin: string, archive = "everyplace.tgz") => `npx --yes --allow-remote=root --package=${origin}/${archive} everyplace`

const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`

const syncFlags = {
  library: "--watch",
  tailscale: "--tailscale --watch",
  files: "--watch --share-agent-files",
  usage: "--watch --share-usage",
}

export const tailscaleWatcherHandoff = "Before starting Tailscale sync, stop the existing foreground watcher or uninstall the background service for this pairing. Keep the same HOME, EVERYPLACE_HOME and --adopt-links-from options."

export function syncCommand(kind: keyof typeof syncFlags, origin: string, workspaceId: string, archive?: string) {
  return `${cliPrefix(origin, archive)} sync ${syncFlags[kind]} --profile ${quote(workspaceId)} --server ${quote(origin)}`
}

export function usageShareCommand(origin: string, workspaceId: string, archive?: string) {
  return syncCommand("usage", origin, workspaceId, archive)
}

export function pairedSyncCommand(origin: string, workspaceId: string, tailscale: boolean, archive?: string) {
  // pair --tailscale always installs the CLI from Everyplace's current hosted origin.
  return syncCommand("library", tailscale && supportsTailscalePairing(origin) ? HOSTED_ORIGIN : origin, workspaceId, archive)
}

/** With `watch` the command keeps the computer it pairs in sync, and resumes only a pairing with that profile. `pair --tailscale` pairs another computer and has no such mode. */
export function pairingCommand(origin: string, archive: string | undefined, { tailscale, peerId, skillsOnly, watch }: Pick<PromptContext, "tailscale" | "peerId" | "skillsOnly"> & { watch?: string }) {
  const args = supportsTailscalePairing(origin) && (peerId || tailscale)
    ? `--tailscale${peerId ? ` --peer ${peerId}` : ""}`
    : `--server ${origin}${watch ? ` --watch --profile ${quote(watch)}` : ""}`
  return `${cliPrefix(origin, archive)} pair ${args}${skillsOnly ? " --skills-only" : ""}`
}

// Only stable identifiers cross the clipboard. Even a name, file or server URL may contain private or untrusted text.
export function actionPrompt({ action, workspace, item, appId, machineId, tailscale, peerId, skillsOnly }: PromptContext, origin: string, archive?: string) {
  const [page, task] = tasks[action]
  const link = new URL(viewPath(item?.id ? pages[item.kind] : page), origin)
  if (workspace) link.searchParams.set("workspace", workspace.id)
  if (workspace && item?.id) link.searchParams.set("item", item.id)
  if (machineId) link.searchParams.set("machineId", machineId)
  if (appId) link.searchParams.set("appId", appId)
  const target = `${task} at ${link.href}`
  if (action === "pair") {
    const sync = workspace ? ` After confirming the profile with \`${cliPrefix(origin, archive)} status\`, offer to run \`${pairedSyncCommand(origin, workspace.id, Boolean(tailscale || peerId), archive)}\`.` : ""
    return `${target} using \`${pairingCommand(origin, archive, { tailscale, peerId, skillsOnly })}\`. Confirm the target. Show me the approval page it prints and let me approve it in my browser. Never approve it for me.${sync}`
  }
  if (["doctor", "usage", "feedback"].includes(action)) return target
  const version = item?.id ? `Stop unless it is version ${item.version}, then ask` : "Ask"
  const prompt = `${target}. ${version} for my approval before making changes.`
  if (action === "tailscale" && workspace) {
    return `${prompt} ${tailscaleWatcherHandoff} Run \`${syncCommand("tailscale", origin, workspace.id, archive)}\` on the chosen computer and verify sharing with everyplace.show.`
  }
  return prompt
}

export const migrationGuidePath = "/guides/migrate-from-executor/SKILL.md"

export function migrationPrompt(origin: string, profile: string) {
  return `Help me migrate from Executor to Everyplace with Executor profile ${JSON.stringify(profile)} using ${origin}${migrationGuidePath}`
}
