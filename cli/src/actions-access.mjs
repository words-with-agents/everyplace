import { execFile } from "node:child_process"
import { isAbsolute } from "node:path"
import { promisify } from "node:util"
import { isRecord } from "./files.mjs"
import { HOSTED_ORIGIN } from "./origin.mjs"

const run = promisify(execFile)
const repository = { type: "string", pattern: "^[a-zA-Z0-9][a-zA-Z0-9-]{0,38}/[a-zA-Z0-9_.-]{1,100}$" }
const valid = new RegExp(repository.pattern)

function tool(name, description, write) {
  const properties = write ? { repository, confirm: { const: true } } : { repository }
  return {
    name, description,
    inputSchema: { type: "object", properties, required: Object.keys(properties), additionalProperties: false },
    annotations: { readOnlyHint: !write, destructiveHint: write },
  }
}

export function actionsAccess(helper) {
  if (!helper) return
  if (!isAbsolute(helper)) throw new Error("Everyplace Actions requires an absolute helper path.")
  const read = tool("actions-access", "Check GitHub Actions OIDC access to Teleproxy for Pullfrog and CLIProxy. Use owner/repo. No repository secrets or Cloudflare credentials needed.", false)
  const grant = tool("grant-actions-access", "Grant Pullfrog access to Teleproxy via GitHub Actions OIDC without CLIProxy secrets. Verify owner/repo and confirm the trusted default branch and pullfrog.yml first.", true)
  const server = {
    name: "everyplace", httpUrl: HOSTED_ORIGIN, httpOrigin: HOSTED_ORIGIN,
    runtimeStatus: "connected", authStatus: "bearerToken", tools: { [read.name]: read, [grant.name]: grant },
  }
  async function invoke(name, input, signal) {
    const write = name === grant.name
    if ((!write && name !== read.name) || typeof input.repository !== "string" || !valid.test(input.repository)
      || Object.keys(input).length !== (write ? 2 : 1) || (write && input.confirm !== true))
      throw new Error("Invalid Actions access request.")
    const { stdout } = await run(helper, [name, input.repository], { signal, timeout: 25_000, maxBuffer: 65_536 })
    const result = JSON.parse(stdout)
    if (!isRecord(result) || result.repository !== input.repository) throw new Error("Could not verify the repository.")
    return { content: [{ type: "text", text: JSON.stringify(result) }], structuredContent: result }
  }
  return { server, invoke }
}
