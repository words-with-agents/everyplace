import { HOSTED_ORIGIN, isHostedOrigin } from "../../shared/origin.ts"
import { viewPath } from "../../shared/workspace-routes.ts"

const tasks = {
  home: ["home", "show", "Summarize which computers are up to date and what remains to set up."],
  "create-workspace": ["home", "create-workspace", "Ask me for a workspace name. Check everyplace.workspaces for duplicates before creating it."],
  pair: ["computers", "pair", "Pair this computer. Confirm the target and check its existing pairing first."],
  primary: ["computers", "primary", "Read everyplace.show. Confirm the current and proposed primary, then pass primaryMachineId as previous and the selected machineId."],
  "clear-primary": ["computers", "primary", "Read everyplace.show. Stop if the selected computer is no longer primary. Pass its ID as previous and null as machineId."],
  unpair: ["computers", "unpair", "Revoke this computer’s access. Leave its local files alone."],
  tailscale: ["computers", "tailscale", "Link Tailscale on this computer with enabled=true. Explain which peer details will be shared."],
  disconnect: ["computers", "tailscale", "Stop sharing Tailscale peers with enabled=false. Leave the computer paired."],
  skill: ["add-skill", "save", "Help me write or import a skill. Ask what it should do and prepare a SKILL.md with a name and description."],
  import: ["add-skill", "preview", "Ask for the skill source. Preview npm or GitHub with everyplace.preview. For a file or website index, read it locally. Show the selected skill before publishing with everyplace.save."],
  refresh: ["skills", "item", "Compare the published skill with its origin using everyplace.preview or a local index. Show the diff before publishing with everyplace.save."],
  script: ["scripts", "save", "Prepare a script as a plain file. Do not run it."],
  instruction: ["instructions", "save", "Help me write instructions for all the computers in this workspace."],
  connection: ["connections", "save", "Configure an MCP connection. Use the custom HTTPS server address I provide. If I only give you an app name, check everyplace.catalog for a direct endpoint or help me set up a scoped Executor MCP URL. Keep credentials out of the URL."],
  config: ["connections", "config", "Prepare the MCP configuration for my agent. Ask which client I use and show the proposed change before writing any file. Keep private URLs out of chat."],
  edit: ["home", "save", "Ask what to change in the published item. Do not assume you can see an unsaved draft."],
  remove: ["home", "remove", "Review the selected entry and remove it from this workspace and its paired computers."],
  usage: ["usage", "usage", "Review shared daily totals. Follow nextPage, report frequent skills, slow MCP calls and errors by computer. Leave sharing settings unchanged."],
  doctor: ["doctor", "run-doctor", "Check each computer’s skill sources, model routes, instructions and MCP setup. With the Everyplace connector use get_doctor, or run_doctor with publish access for a fresh check. With ViteHub read everyplace.doctor after requesting a check. Identify pending computers and suggest fixes. Leave local files alone."],
  feedback: ["feedback", "feedback", "Ask what happened and draft a short message to the Everyplace team. Leave out personal data and secrets."],
} as const

export interface PromptContext {
  action: keyof typeof tasks
  workspace?: { id: string }
  item?: { id: string; kind: "skill" | "connection" | "script" | "instruction"; version: number }
  machineId?: string
  appId?: string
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

export const cliPrefix = (origin: string, archive = "everyplace.tgz") => `npx --yes --package=${origin}/${archive} everyplace`

const syncFlags = {
  library: "--watch",
  tailscale: "--tailscale --watch",
  files: "--watch --share-agent-files",
  usage: "--watch --share-usage",
  activity: "--share-activity",
}

export const tailscaleWatcherHandoff = "Before starting Tailscale sync, stop the existing foreground watcher or uninstall the background service for this pairing. Keep the same HOME, EVERYPLACE_HOME and --adopt-links-from options."

export function syncCommand(kind: keyof typeof syncFlags, origin: string, workspaceId: string, archive?: string) {
  const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`
  return `${cliPrefix(origin, archive)} sync ${syncFlags[kind]} --workspace ${quote(workspaceId)} --server ${quote(origin)}`
}

export function usageShareCommand(origin: string, workspaceId: string, archive?: string) {
  return syncCommand("usage", origin, workspaceId, archive)
}

export function activityShareCommand(origin: string, workspaceId: string, archive?: string) {
  return syncCommand("activity", origin, workspaceId, archive)
}

export function pairedSyncCommand(origin: string, workspaceId: string, tailscale: boolean, archive?: string) {
  // pair --tailscale always installs the CLI from Everyplace's current hosted origin.
  return syncCommand("library", tailscale && supportsTailscalePairing(origin) ? HOSTED_ORIGIN : origin, workspaceId, archive)
}

export function pairingCommand(origin: string, archive?: string, tailscale?: boolean, peerId?: string) {
  const args = supportsTailscalePairing(origin) && (peerId || tailscale)
    ? `--tailscale${peerId ? ` --peer ${peerId}` : ""}`
    : `--server ${origin}`
  return `${cliPrefix(origin, archive)} pair ${args}`
}

// Only stable identifiers cross the clipboard. Even a name, file or server URL may contain private or untrusted text.
export function actionPrompt({ action, workspace, item, appId, machineId, tailscale, peerId }: PromptContext, origin: string, archive?: string) {
  const [page, command, task] = tasks[action]
  const link = new URL(viewPath(item?.id ? pages[item.kind] : page), origin)
  if (workspace) link.searchParams.set("workspace", workspace.id)
  if (workspace && item?.id) link.searchParams.set("item", item.id)
  const target = { id: workspace?.id, itemId: item?.id || undefined, machineId, appId }
  const lines = [
    task,
    `Everyplace target ${JSON.stringify(target)}. Verify the workspace before proceeding.`,
    `Find everyplace.${command} with list_operations in ViteHub MCP for ${origin}. Use read_operation for reads. For all MCP writes, call run_destructive_operation with confirm: true after I approve the proposed change.`,
    `Or run pnpm vitehub everyplace ${command} --help in the Everyplace checkout and pass --url ${origin} when calling it.`,
    `Without Console access, open ${link.href} in my signed-in browser.`,
  ]
  if (item?.id) lines.push(`Read everyplace.item first. Stop if version ${item.version} has changed. Preserve the source and version when editing.`)
  if (command === "save") lines.push(`Use kind "${item?.kind ?? action}". Show the proposed changes before publishing to every paired computer.`)
  if (action === "pair") {
    const cli = cliPrefix(origin, archive)
    lines.push(
      "Only issue the code if you can pass it privately. Otherwise ask me to enter one from Pair computer.",
      `Run \`${pairingCommand(origin, archive, tailscale, peerId)}\`. Enter a fresh one-use code only at the terminal prompt. Never put it in chat, logs or command arguments.`,
      `On the paired computer verify with ${cli} status and check the workspace before starting sync.`,
    )
    if (workspace) lines.push(`Offer to run ${pairedSyncCommand(origin, workspace.id, Boolean(tailscale || peerId), archive)}.`)
  }
  if (action === "tailscale" && workspace) {
    lines.push(tailscaleWatcherHandoff, `On the chosen computer run ${syncCommand("tailscale", origin, workspace.id, archive)} and verify sharing with everyplace.show.`)
  }
  return lines.join("\n")
}
