import { execFile } from "node:child_process"
import { promisify } from "node:util"
import { createInterface } from "node:readline"

const LOGIN = /^[A-Za-z0-9][A-Za-z0-9-]{0,38}$/
const SEGMENT = /^(?!\.{1,2}$)[A-Za-z0-9_.-]{1,100}$/
const VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"]
const NO_ARGUMENTS = { type: "object", properties: {}, additionalProperties: false }
const READ_ONLY = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true }

const MAX_FILE_BYTES = 64 * 1024

const TOOLS = [
  { name: "github_identity", description: "Show which github.com account the GitHub CLI is signed in as, and whether it is the expected one.", inputSchema: NO_ARGUMENTS, annotations: { title: "GitHub account", ...READ_ONLY } },
  { name: "github_repo", description: "Read metadata of the one pinned repository, after the signed-in account matches the expected one.", inputSchema: NO_ARGUMENTS, annotations: { title: "Repository details", ...READ_ONLY } },
  { name: "github_last_commit", description: "Read the latest commit of the one pinned repository, after the signed-in account matches the expected one.", inputSchema: NO_ARGUMENTS, annotations: { title: "Latest commit", ...READ_ONLY } },
]

class Refusal extends Error {}

function parseFiles(files) {
  const paths = [...new Set(files)]
  if (paths.some((path) => typeof path !== "string" || path.length > 300 || !path.split("/").every((segment) => SEGMENT.test(segment)))) {
    throw new Error("Run loadout github --login <github login> --repo <owner/name> [--file <relative/path>].")
  }
  return paths
}

function parseGithubTarget({ login, repo }) {
  const [owner, name, extra] = typeof repo === "string" ? repo.split("/") : []
  if (typeof login !== "string" || !LOGIN.test(login) || extra !== undefined || !LOGIN.test(owner ?? "") || !SEGMENT.test(name ?? "")) {
    throw new Error("Run loadout github --login <github login> --repo <owner/name>.")
  }
  return { login, repo: `${owner}/${name}` }
}

const runFile = promisify(execFile)
async function runGh(args) {
  const env = { ...process.env, GH_PROMPT_DISABLED: "1", GH_NO_UPDATE_NOTIFIER: "1", NO_COLOR: "1" }
  for (const name of ["GH_HOST", "GH_REPO", "GH_DEBUG", "DEBUG", "GH_PAGER", "PAGER", "GH_ENTERPRISE_TOKEN", "GITHUB_ENTERPRISE_TOKEN"]) delete env[name]
  const { stdout } = await runFile("gh", args, { env, timeout: 15_000 })
  return stdout
}

const api = (path) => ["api", "--hostname", "github.com", "--method", "GET", path]
const text = (value, max = 500) => (typeof value === "string" ? value.slice(0, max) : null)

export async function serveGithub({ login, repo, files = [], input = process.stdin, output = process.stdout, run = runGh }) {
  const target = parseGithubTarget({ login, repo })
  const paths = parseFiles(files)
  const read = async (args) => {
    try {
      return JSON.parse(await run(args))
    } catch {
      throw new Refusal("GitHub CLI is unavailable, not signed in to github.com, or could not read this.")
    }
  }
  const identity = async () => {
    const authenticated = (await read(api("user"))).login
    if (typeof authenticated !== "string") throw new Refusal("GitHub CLI is unavailable, not signed in to github.com, or could not read this.")
    return { expected: target.login, authenticated, matches: authenticated.toLowerCase() === target.login.toLowerCase() }
  }
  const verified = async () => {
    if (!(await identity()).matches) throw new Refusal("The signed-in GitHub account is not the expected one.")
  }
  function checkRepository(name) {
    if (name?.toLowerCase() !== target.repo.toLowerCase()) throw new Refusal("The repository has moved. Check the configured owner and name.")
  }
  const handlers = {
    async github_read_file({ path }) {
      await verified()
      const data = await read(api(`repos/${target.repo}/contents/${path.split("/").map(encodeURIComponent).join("/")}`))
      if (Array.isArray(data)) throw new Refusal("This path is not a plain file.")
      const link = typeof data.html_url === "string" ? new URL(data.html_url) : null
      if (link?.hostname !== "github.com") throw new Refusal("GitHub returned an unexpected file.")
      checkRepository(link.pathname.split("/").slice(1, 3).join("/"))
      if (data.type !== "file" || data.path !== path || data.encoding !== "base64" || typeof data.content !== "string") throw new Refusal("This path is not a plain file.")
      if (data.size > MAX_FILE_BYTES) throw new Refusal("This file is larger than 64 KiB.")
      const bytes = Buffer.from(data.content, "base64")
      if (bytes.length > MAX_FILE_BYTES || bytes.length !== data.size || bytes.includes(0)) throw new Refusal("This file is not small UTF-8 text.")
      try {
        return { path, size: bytes.length, content: new TextDecoder("utf-8", { fatal: true }).decode(bytes) }
      } catch {
        throw new Refusal("This file is not small UTF-8 text.")
      }
    },
    github_identity: identity,
    async github_repo() {
      await verified()
      const data = await read(api(`repos/${target.repo}`))
      checkRepository(data.full_name)
      return {
        fullName: text(data.full_name), visibility: text(data.visibility), defaultBranch: text(data.default_branch), description: text(data.description),
        archived: data.archived === true, pushedAt: text(data.pushed_at), language: text(data.language), url: text(data.html_url),
      }
    },
    async github_last_commit() {
      await verified()
      const [commit] = await read(api(`repos/${target.repo}/commits?per_page=1`))
      if (!commit) throw new Refusal("The pinned repository has no commits.")
      checkRepository(new URL(commit.html_url).pathname.split("/").slice(1, 3).join("/"))
      return { sha: text(commit.sha, 64), subject: text(commit.commit?.message?.split("\n")[0]), date: text(commit.commit?.author?.date), url: text(commit.html_url) }
    },
  }

  const tools = paths.length === 0 ? TOOLS : [...TOOLS, {
    name: "github_read_file",
    description: "Read one selected small UTF-8 text file of the one pinned repository, after the signed-in account matches the expected one.",
    inputSchema: { type: "object", properties: { path: { type: "string", enum: paths } }, required: ["path"], additionalProperties: false },
    annotations: { title: "Repository file", ...READ_ONLY },
  }]
  const failure = (id, code, message) => ({ jsonrpc: "2.0", id, error: { code, message } })
  async function handle(message) {
    if (!message || typeof message !== "object" || Array.isArray(message) || message.jsonrpc !== "2.0" || typeof message.method !== "string") {
      return failure(null, -32600, "Invalid request.")
    }
    const { id, method, params } = message
    if (id === undefined) return null
    const ok = (result) => ({ jsonrpc: "2.0", id, result })
    if (method === "initialize") {
      const asked = params?.protocolVersion
      return ok({ protocolVersion: VERSIONS.includes(asked) ? asked : VERSIONS[0], capabilities: { tools: {} }, serverInfo: { name: "loadout-github", version: "0.0.0" } })
    }
    if (method === "ping") return ok({})
    if (method === "tools/list") return ok({ tools })
    if (method !== "tools/call") return failure(id, -32601, "Method not found.")
    const args = params?.arguments
    if (typeof params?.name !== "string" || !tools.some((tool) => tool.name === params.name)) return failure(id, -32602, "Unknown tool.")
    const keys = args && typeof args === "object" && !Array.isArray(args) ? Object.keys(args) : null
    if (params.name === "github_read_file") {
      if (keys?.length !== 1 || keys[0] !== "path" || !paths.includes(args.path)) return failure(id, -32602, "Choose one of the allowed paths.")
    } else if (args !== undefined && (!keys || keys.length > 0)) {
      return failure(id, -32602, "This tool takes no arguments.")
    }
    try {
      return ok({ content: [{ type: "text", text: JSON.stringify(await handlers[params.name](args)) }] })
    } catch (error) {
      const message = error instanceof Refusal ? error.message : "The GitHub read failed."
      return ok({ isError: true, content: [{ type: "text", text: message }] })
    }
  }

  for await (const line of createInterface({ input, crlfDelay: Infinity })) {
    if (!line.trim()) continue
    let message
    try {
      message = JSON.parse(line)
    } catch {
      output.write(JSON.stringify(failure(null, -32700, "Parse error.")) + "\n")
      continue
    }
    const reply = await handle(message)
    if (reply) output.write(JSON.stringify(reply) + "\n")
  }
  return 0
}
