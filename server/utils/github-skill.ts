import { Buffer } from "node:buffer"
import { HTTPError } from "h3"
import { LIMITS, parseSource } from "../../shared/skill-import.ts"
import { getWorkspace, type Db } from "./everyplace.ts"

type Review = { version: number; push?: { branch: string; sha: string } }

function invalidSkillFile() {
  return new HTTPError({ status: 422, message: "Choose a SKILL.md file up to 256 KB." })
}

export async function githubSkill(db: Db, userId: string, workspaceId: string, itemId: string, review: Review, token: string) {
  const workspace = await getWorkspace(db, userId, workspaceId)
  const item = workspace.items.find(i => i.id === itemId)
  if (!item || item.kind !== "skill" || item.shared || item.managed)
    throw new HTTPError({ status: 400, message: "Choose an editable GitHub skill." })
  if (item.version !== review.version) throw new HTTPError({ status: 409, message: "The saved skill changed. Review it again." })
  const source = parseSource(item.source)
  if (source.kind !== "github") throw new HTTPError({ status: 400, message: "Invalid GitHub source." })
  const repo = `${source.owner}/${source.repo}`
  const path = source.path ? `${source.path}/SKILL.md` : "SKILL.md"
  const contents = "/contents/" + path.split("/").map(encodeURIComponent).join("/")
  async function request(url: string, update?: object) {
    const response = await fetch(`https://api.github.com/repos/${repo}${url}`, {
      redirect: "error", signal: AbortSignal.timeout(15000),
      headers: { authorization: `Bearer ${token}`, "user-agent": "everyplace", "content-type": "application/json" },
      ...(update && { method: "PUT", body: JSON.stringify(update) }),
    })
    if (response.status === 401) throw new HTTPError({ status: 401, message: "Reconnect GitHub to continue." })
    if (response.status === 404) throw new HTTPError({ status: 404, message: "Check repository access, the branch and the SKILL.md path. Tags and commits are read-only." })
    if (response.status === 409) throw new HTTPError({ status: 409, message: "GitHub changed. Compare again before pushing." })
    if (!response.ok) throw new HTTPError({ status: 502, message: "GitHub declined the request. Check repository permissions and branch rules." })
    return response
  }
  const response = await request("")
  const repository = await response.json() as { default_branch: string; permissions?: { push?: boolean }; private: boolean }
  const scopes = response.headers.get("x-oauth-scopes")?.split(/,\s*/) ?? []
  const authorized = scopes.includes("repo") || (!repository.private && scopes.includes("public_repo"))
  const branch = source.ref ?? repository.default_branch
  if (source.ref) await request("/branches/" + encodeURIComponent(branch))
  if (review.push && review.push.branch !== branch) throw new HTTPError({ status: 409, message: "The origin branch changed. Compare again." })
  const file = await (await request(`${contents}?ref=${encodeURIComponent(branch)}`)).json() as {
    type: string; encoding: string; size: number; content: string; sha: string
  }
  if (file.type !== "file" || file.encoding !== "base64" || file.size > LIMITS.skillFile) throw invalidSkillFile()
  const body = new TextDecoder("utf-8", { fatal: true }).decode(Buffer.from(file.content, "base64"))
  const access = repository.permissions?.push !== true ? "read" : authorized ? "write" : "authorize"
  if (!review.push) return { state: "review", repo, path, branch, body, sha: file.sha, access, private: repository.private } as const
  if (access !== "write") throw new HTTPError({ status: 403, message: "You need write access to this repository." })
  if (file.sha !== review.push.sha || body === item.body)
    throw new HTTPError({ status: 409, message: "GitHub changed. Compare again before pushing." })
  const content = Buffer.from(item.body, "utf8")
  if (content.byteLength > LIMITS.skillFile) throw invalidSkillFile()
  const result = await (await request(contents, {
    branch, sha: file.sha, message: `feat(skills): update ${item.name}`, content: content.toString("base64"),
  })).json() as { commit: { sha: string } }
  return { state: "pushed", url: `https://github.com/${repo}/commit/${result.commit.sha}` } as const
}
