import { Buffer } from "node:buffer"
import { HTTPError } from "h3"
import { BranchMovedError, forgeErrorStatus, RateLimitedError, repoRef } from "vite-hub/forge"
import { validateSkillFiles, validateSkillFolder } from "../../shared/skill-folder.ts"
import { LIMITS, parseSource } from "../../shared/skill-import.ts"
import { skillGithubProvider } from "./github.ts"
import { getItem, newId, type Db } from "./everyplace.ts"

type Review = { version: number; push?: { mode: "direct" | "pull-request"; branch: string; sha: string } }

function githubError(error: unknown): never {
  const status = forgeErrorStatus(error)
  if (status === 401) throw new HTTPError({ status, message: "Reconnect GitHub to continue." })
  if (status === 404) throw new HTTPError({ status, message: "Check repository access, the branch and the SKILL.md path. Tags and commits are read-only." })
  if (status === 409 || error instanceof BranchMovedError)
    throw new HTTPError({ status: 409, message: "GitHub changed. Compare again before publishing." })
  if (error instanceof RateLimitedError)
    throw new HTTPError({ status: 429, message: "GitHub is limiting requests. Compare again in a few minutes." })
  // No status means no answer, an unreadable one or a redirect, which is what a renamed repository gets.
  // A direct publish may still have landed, and comparing again shows it. The branch of a pull request does not show there.
  if (!status || status >= 500)
    throw new HTTPError({ status: 502, message: "GitHub gave no usable answer. Compare again in a minute. If it repeats, check the repository name in the source." })
  throw new HTTPError({ status: 502, message: "GitHub declined the request. Check repository permissions and branch rules." })
}

export async function githubSkill(db: Db, userId: string, workspaceId: string, itemId: string, review: Review, token: string) {
  const item = await getItem(db, userId, workspaceId, itemId)
  if (!item || item.kind !== "skill" || item.shared || item.managed)
    throw new HTTPError({ status: 400, message: "Choose an editable GitHub skill." })
  if (item.version !== review.version) throw new HTTPError({ status: 409, message: "The saved skill changed. Review it again." })
  const source = parseSource(item.source)
  if (source.kind !== "github") throw new HTTPError({ status: 400, message: "Invalid GitHub source." })
  const repo = `${source.owner}/${source.repo}`
  const path = source.path ? `${source.path}/SKILL.md` : "SKILL.md"
  const github = await skillGithubProvider(token)
  const ref = repoRef(github, repo)
  const root = `/repos/${repo}`
  const fetchRepo = () => github.request<{
    default_branch: string; permissions?: { push?: boolean }; private: boolean
  }>("GET", root)
  const fetchBranch = (name: string) => github.request<{ commit: { sha: string } }>(
    "GET", `${root}/branches/${encodeURIComponent(name)}`,
  )
  const [repoResult, branchResult] = source.ref
    ? await Promise.allSettled([fetchRepo(), fetchBranch(source.ref)])
    : [await fetchRepo().then(value => ({ status: "fulfilled" as const, value }), reason => ({ status: "rejected" as const, reason })), null]
  if (repoResult.status === "rejected") githubError(repoResult.reason)
  const { data: repository, headers } = repoResult.value
  const scopes = headers.get("x-oauth-scopes")?.split(/,\s*/) ?? []
  const authorized = scopes.includes("repo") || (!repository.private && scopes.includes("public_repo"))
  const access = repository.permissions?.push !== true ? "read" : authorized ? "write" : "authorize"
  const branch = source.ref ?? repository.default_branch
  const { push } = review
  if (push && access !== "write") throw new HTTPError({ status: 403, message: "You need write access to this repository." })
  if (push && push.branch !== branch) throw new HTTPError({ status: 409, message: "The origin branch changed. Compare again." })

  // Only branches are writable. Pin the file read and both publication paths to the same commit.
  if (branchResult?.status === "rejected") githubError(branchResult.reason)
  const { data: origin } = branchResult ? branchResult.value : await fetchBranch(branch).catch(githubError)
  const sha = origin.commit.sha
  if (push && push.sha !== sha) throw new HTTPError({ status: 409, message: "GitHub changed. Compare again before publishing." })
  const { data: file } = await github.request<{
    type: string; encoding: string; size: number; content: string
  }>("GET", `${root}/contents/${path.split("/").map(encodeURIComponent).join("/")}`, { query: { ref: sha } }).catch(githubError)
  if (file.type !== "file" || file.encoding !== "base64" || file.size > LIMITS.skillFile || (push && Buffer.byteLength(item.body) > LIMITS.skillFile))
    throw new HTTPError({ status: 422, message: "Choose a SKILL.md file up to 256 KB." })
  const body = new TextDecoder("utf-8", { fatal: true }).decode(Buffer.from(file.content, "base64"))
  if (!push) return { state: "review", repo, path, branch, body, sha, access, private: repository.private } as const
  if (body === item.body) throw new HTTPError({ status: 409, message: "GitHub already matches the saved skill." })

  try {
    const skill = { body: item.body, files: {} }
    if (source.path) validateSkillFolder({ ...skill, name: source.path.split("/").at(-1)! })
    else validateSkillFiles(skill)
  } catch (cause) {
    throw new HTTPError({ status: 422, message: cause instanceof Error ? cause.message : "Invalid SKILL.md." })
  }

  const message = `feat(skills): update ${item.name}`
  const direct = push.mode === "direct"
  const head = direct ? branch : newId(`everyplace/${item.name}-`)
  const commit = await github.contents.commitFiles(ref, {
    branch: head, message, changes: [{ path, content: item.body }],
    ...(direct ? { expectedHead: sha } : { createFrom: sha }),
  }).catch(githubError)
  if (direct) return { state: "pushed", url: commit.url } as const
  try {
    const pull = await github.threads.create(ref, { kind: "pull_request", title: message, head, base: branch })
    return { state: "pull-request", url: pull.url } as const
  } catch {
    const compare = github.urlFor({ compare: { repo: ref, base: branch, head } })
    return { state: "branch-created", head, url: `${compare}?expand=1` } as const
  }
}
