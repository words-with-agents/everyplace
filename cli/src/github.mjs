import { execFile, spawnSync } from "node:child_process"
import { promisify } from "node:util"
import { jsonLines } from "./json-lines.mjs"

const LOGIN = /^[A-Za-z0-9][A-Za-z0-9-]{0,38}$/
const SEGMENT = /^(?!\.{1,2}$)[A-Za-z0-9_.-]{1,100}$/
const VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"]
const READ_ONLY = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true }

const CHECK_CONCLUSIONS = new Set(["success", "failure", "neutral", "cancelled", "skipped", "timed_out", "action_required", "stale", "startup_failure"])
const PULL_FIELDS = "{number, title, state, draft, merged, base: {repo: {full_name: .base.repo.full_name}}, head: {sha: .head.sha}}"
const POSITIVE_INTEGER = { type: "integer", minimum: 1 }
const positiveInteger = value => Number.isSafeInteger(value) && value > 0
const PASSING = new Set(["success", "neutral", "skipped"])
const MAX_FAILED_CHECKS = 10
const MAX_PROSE = 4000
const CHECK_FIELDS = `{total_count, check_runs: [.check_runs[] |
  {url, head_sha, status, conclusion} +
  (if .status == "completed" and (.conclusion as $c | ${JSON.stringify([...PASSING])} | index($c) == null)
   then {id, name, html_url, app: {name: .app.name},
     output: {title: .output.title[:500], summary: .output.summary[:${MAX_PROSE + 1}], annotations_count: .output.annotations_count}}
   else {} end)]}`
const MAX_FILE_BYTES = 64 * 1024
const MAX_GIT_OBJECTS = 256
const MAX_IN_FLIGHT = 4
const ACCOUNT_MS = 5 * 60_000
const UTF8_DECODER = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true })

const tool = (name, title, description, properties = {}, required = []) => ({
  name, description, inputSchema: { type: "object", properties, ...(required.length > 0 && { required }), additionalProperties: false }, annotations: { title, ...READ_ONLY },
})

// The repositories are the ones the operator passed as --repo. Any other is refused before gh runs: by the enum, or by allowedRepo when an owner/* is among them.
function githubTools({ choices, repos, owners }, paths) {
  const fallback = repos.length > 0 ? `Defaults to ${repos[0]}.` : ""
  const repo = owners.length > 0
    ? { type: "string", pattern: "^[\\w-]+/[\\w.-]+$", description: `One of ${choices.join(", ")}, where * is any name. ${fallback}`.trim() }
    : { type: "string", enum: repos, description: fallback }
  const page = POSITIVE_INTEGER
  const tools = [
    tool("github_identity", "GitHub account", "Show which github.com account the GitHub CLI is signed in as, and whether it is the expected one."),
    tool("github_repo", "Repository details", "Read metadata of a configured repository, after the signed-in account matches the expected one.", { repo }),
    tool("github_last_commit", "Latest commit", "Read the latest commit of a configured repository, after the signed-in account matches the expected one.", { repo }),
    tool("github_open_pulls", "Open pull requests", "List open pull requests (PRs) in a configured repository, newest first. Pages start at 1 and contain up to 20 results.", { repo, page }),
    tool("github_pull", "Pull request and checks", `Read a pull request (PR) in a configured repository, count checks on its latest commit and explain up to ${MAX_FAILED_CHECKS} failed ones with their summary and annotations. Counts cover up to 100 check runs. Check truncated before relying on them.`, { repo, number: POSITIVE_INTEGER }, ["number"]),
    tool("github_search_pulls", "Search pull request titles", "Search open and closed pull requests (PRs) in a configured repository for a phrase in their titles. Use letters, numbers, spaces and punctuation from ._()-:!,?'. Up to 50 pages of 20 summaries.",
      { repo, title: { type: "string", minLength: 1, maxLength: 100, pattern: "^(?=.*\\S)[\\p{L}\\p{N} ._():!,?'-]{1,100}$" }, page: { ...page, maximum: 50 } }, ["title"]),
    tool("github_open_issues", "Open issues", "List open issues in a configured repository, newest first. Up to 50 pages of 20 summaries.", { repo, page: { ...page, maximum: 50 } }),
    tool("github_issue", "Issue, comments and linked pull requests", "Read an issue in a configured repository with its state, description and timeline: comments, linked pull requests and other references, closing and reopening. Each page covers 30 timeline events, oldest first. Continue while more is true.", { repo, number: POSITIVE_INTEGER, page }, ["number"]),
    tool("github_runs", "Workflow runs", "List GitHub Actions workflow runs in a configured repository with their times, newest first. Pages of 50. Pass event, such as pull_request, to keep one trigger.", { repo, event: { type: "string", pattern: "^[a-z_]{1,50}$" }, page }),
    tool("github_run_jobs", "Workflow job timings", "Read the job timings of a GitHub Actions workflow run: how long each job and step of its latest attempt took. Pages of 30 jobs.", { repo, run: { ...POSITIVE_INTEGER, description: "The id from github_runs, or from the URL of a failed check." }, page }, ["run"]),
    ...(paths.length > 0 ? [tool("github_read_file", "Repository file", `Read one selected small UTF-8 text file of ${repos[0]}, after the signed-in account matches the expected one.`, { path: { type: "string", enum: paths } }, ["path"])] : []),
  ]
  if (repos.length === 0) {
    for (const { inputSchema } of tools) if (inputSchema.properties.repo) inputSchema.required = ["repo", ...(inputSchema.required ?? [])]
  }
  return tools
}

function argumentProblem({ properties, required = [] }, args = {}) {
  if (!args || typeof args !== "object" || Array.isArray(args)) return "Pass the arguments as an object."
  const missing = required.find(name => args[name] === undefined)
  if (missing) return `Pass ${missing}.`
  for (const [name, value] of Object.entries(args)) {
    if (!Object.hasOwn(properties, name)) return `Unknown argument. This tool takes ${Object.keys(properties).join(", ") || "no arguments"}.`
    const { type, enum: allowed, maximum = Infinity, pattern } = properties[name]
    if (type === "integer" && !(positiveInteger(value) && value <= maximum)) return `Choose a positive whole number${maximum < Infinity ? ` up to ${maximum}` : ""} for ${name}.`
    if (allowed && !allowed.includes(value)) return `Choose one of these for ${name}: ${allowed.join(", ")}.`
    if (pattern && !(typeof value === "string" && new RegExp(pattern, "u").test(value))) return `The ${name} has characters or a length this tool does not accept.`
  }
}

class Refusal extends Error {}
class PermissionDenied extends Refusal {}

function parseFiles(files) {
  const paths = [...new Set(files)]
  if (paths.some((path) => typeof path !== "string" || path.length > 300 || !path.split("/").every((segment) => SEGMENT.test(segment)))) {
    throw new Error("Run everyplace github --login <github login> --repo <owner/name> [--file <relative/path>].")
  }
  return paths
}

function parseGithubTarget({ login, repo }, anyName = false) {
  const [owner, name, extra] = typeof repo === "string" ? repo.split("/") : []
  if (typeof login !== "string" || !LOGIN.test(login) || extra !== undefined || !LOGIN.test(owner ?? "") || !(SEGMENT.test(name ?? "") || (anyName && name === "*"))) {
    throw new Error("Run everyplace github --login <github login> --repo <owner/name>.")
  }
  return { login, repo: `${owner}/${name}` }
}

function parseRepos(login, names) {
  const choices = [...new Set(names.map(repo => parseGithubTarget({ login, repo }, true).repo))]
  return { choices, repos: choices.filter(name => !name.endsWith("/*")), owners: choices.filter(name => name.endsWith("/*")).map(name => name.slice(0, -2)) }
}

// The result becomes part of an API path: an exact choice, or the operator's own spelling of the owner and one checked segment.
function allowedRepo({ repos, owners }, asked) {
  const same = (a, b) => a.toLowerCase() === b.toLowerCase()
  const exact = repos.find(name => same(name, asked))
  if (exact) return exact
  const [askedOwner, name, extra] = asked.split("/")
  const owner = owners.find(name => same(name, askedOwner))
  return owner && extra === undefined && SEGMENT.test(name ?? "") ? `${owner}/${name}` : undefined
}

const runFile = promisify(execFile)
function ghEnvironment(token) {
  const env = { ...process.env, ...(token && { GH_TOKEN: token }), GH_PROMPT_DISABLED: "1", GH_NO_UPDATE_NOTIFIER: "1", NO_COLOR: "1" }
  for (const name of ["GH_HOST", "GH_REPO", "GH_DEBUG", "DEBUG", "GH_PAGER", "PAGER", "GH_ENTERPRISE_TOKEN", "GITHUB_ENTERPRISE_TOKEN"]) delete env[name]
  return env
}

async function runGh(args, token) {
  // Allow for UTF-8 and JSON escaping across 100 bounded check summaries.
  const { stdout } = await runFile("gh", args, { env: ghEnvironment(token), timeout: 15_000, maxBuffer: 4 * 1024 * 1024 })
  return stdout
}

const api = (path, filter) => ["api", "--hostname", "github.com", "--method", "GET", ...(filter ? ["--jq", filter] : []), path]
const text = (value, max = 500) => (typeof value === "string" ? value.slice(0, max) : null)
const prose = value => (value?.length > MAX_PROSE ? `${value.slice(0, MAX_PROSE)}\n[Cut at ${MAX_PROSE} characters]` : value ?? null)
// GitHub can date the end of a skipped job or step before its start.
const seconds = ({ started_at: start, completed_at: end }) => (start && end ? Math.max(0, (Date.parse(end) - Date.parse(start)) / 1000) : null)
const gitSha = (value) => typeof value === "string" && /^[a-f0-9]{40}$/.test(value)

// Each group of readers shares a fixed token and its verification deadline.
function githubReader(target, run, objectCache, account) {
  // A used-up quota fails every REST read while the sign-in is fine. The status comes first, so a gateway can tell it from a sign-in problem.
  // Search has a quota of its own, so its reset time is read from there and never from the one for other reads.
  const probes = account?.probes ?? new Map()
  const inspectQuota = async (search) => {
    let left
    try {
      // GitHub does not count this read against the quota.
      left = JSON.parse(await run(api("rate_limit", `.resources.${search ? "search" : "core"} | {remaining, reset}`), account?.token))
    } catch {}
    const until = left?.remaining === 0 && Number.isSafeInteger(left.reset)
      ? `is used up until ${new Date(left.reset * 1000).toISOString().slice(11, 16)} UTC`
      : "is limited for a few minutes"
    const other = search ? "other reads have their own quota" : "GraphQL has its own quota"
    return new Refusal(`429: GitHub's ${search ? "search" : "REST"} quota for this account ${until}. The sign-in is fine, and ${other}.`)
  }
  const quota = (search) => {
    if (!probes.has(search)) probes.set(search, inspectQuota(search).finally(() => probes.delete(search)))
    return probes.get(search)
  }
  const unavailable = () => new Refusal("GitHub CLI is unavailable, not signed in to github.com, or could not read this.")
  const read = async (args, token = account?.token) => {
    try {
      return JSON.parse(await run(args, token))
    } catch (error) {
      if (/rate limit/i.test(error?.stderr)) throw await quota(args.at(-1).startsWith("search/"))
      const status = /\(HTTP (403|404)\)/.exec(error?.stderr)?.[1]
      if (status === "403") throw new PermissionDenied("GitHub refused this read (403). The signed-in account or its token lacks a permission this read needs.")
      if (status === "404") throw new Refusal("404: GitHub found nothing here, or the signed-in account cannot see it.")
      throw unavailable()
    }
  }
  const identity = async (token = null) => {
    const authenticated = (await read(api("user"), token)).login
    if (typeof authenticated !== "string") throw unavailable()
    return { expected: target.login, authenticated, matches: authenticated.toLowerCase() === target.login.toLowerCase() }
  }
  // A token never changes account, so GitHub does not have to say whose it is each time.
  const verified = async () => {
    if (account && Date.now() < account.until) return
    const token = account?.token
    if (!(await identity(token)).matches) throw new Refusal("The signed-in GitHub account is not the expected one.")
    if (account) account.until = Date.now() + ACCOUNT_MS
  }
  function checkRepository(name) {
    if (name?.toLowerCase() !== target.repo.toLowerCase()) throw new Refusal("The repository has moved. Check the configured owner and name.")
  }
  function checkRepositoryLink(value, hostname, prefix = "") {
    const link = typeof value === "string" ? URL.parse(value) : null
    if (link?.protocol !== "https:" || link.hostname !== hostname || !link.pathname.startsWith(`/${prefix}`)) {
      throw new Refusal("GitHub returned an unexpected repository link.")
    }
    checkRepository(link.pathname.slice(1 + prefix.length).split("/").slice(0, 2).join("/"))
  }
  const latestCommit = async (branch) => {
    const ref = branch ? `&sha=${encodeURIComponent(branch)}` : ""
    const [commit] = await read(api(`repos/${target.repo}/commits?per_page=1${ref}`))
    if (!commit) throw new Refusal("The repository has no commits.")
    checkRepositoryLink(commit.html_url, "github.com")
    return commit
  }
  const inflight = new Map()
  const gitObject = async (kind, sha) => {
    if (!gitSha(sha)) throw new Refusal("GitHub returned an unexpected Git object.")
    const cacheKey = objectCache ? `${kind}/${sha}` : null
    if (cacheKey && objectCache.has(cacheKey)) {
      const cached = objectCache.get(cacheKey)
      objectCache.delete(cacheKey)
      objectCache.set(cacheKey, cached)
      return cached
    }
    const flightKey = `${kind}/${sha}`
    const pending = inflight.get(flightKey)
    if (pending) return pending
    const request = (async () => {
      const data = await read(api(`repos/${target.repo}/git/${kind}/${sha}`))
      if (data?.sha !== sha) throw new Refusal("GitHub returned an unexpected Git object.")
      checkRepositoryLink(data.url, "api.github.com", "repos/")
      if (cacheKey) {
        const cacheableTree = kind === "trees" && !data.truncated && Array.isArray(data.tree)
        const cacheableBlob = kind === "blobs" && data.encoding === "base64" && typeof data.size === "number" && data.size <= MAX_FILE_BYTES && typeof data.content === "string" && data.content.length <= MAX_FILE_BYTES * 2
        if (cacheableTree || cacheableBlob) {
          if (objectCache.size >= MAX_GIT_OBJECTS) objectCache.delete(objectCache.keys().next().value)
          objectCache.set(cacheKey, data)
        }
      }
      return data
    })()
    inflight.set(flightKey, request)
    try {
      return await request
    } finally {
      if (inflight.get(flightKey) === request) inflight.delete(flightKey)
    }
  }
  const directory = async (sha) => {
    const { tree, truncated } = await gitObject("trees", sha)
    if (truncated || !Array.isArray(tree)) throw new Refusal("GitHub did not return a complete directory tree.")
    return tree
  }
  return { read, identity, verified, checkRepository, checkRepositoryLink, latestCommit, gitObject, directory }
}

export async function checkPublishPaths(paths, root, directory) {
  const directories = new Map()
  let active = paths.map((path, pathIndex) => ({ pathIndex, segments: path.split("/"), sha: root }))
  let firstError = null
  for (let index = 0; active.length > 0; index++) {
    const missing = [...new Set(active.map(item => item.sha).filter(sha => !directories.has(sha)))]
    const errors = new Map()
    for (let start = 0; start < missing.length; start += MAX_IN_FLIGHT) {
      const batch = missing.slice(start, start + MAX_IN_FLIGHT)
      const settled = await Promise.allSettled(batch.map(async sha => new Map((await directory(sha)).map(entry => [entry.path, entry]))))
      for (const [offset, result] of settled.entries()) {
        if (result.status === "fulfilled") directories.set(batch[offset], result.value)
        else errors.set(batch[offset], result.reason)
      }
    }
    const nextActive = []
    for (const item of active) {
      if (firstError && item.pathIndex >= firstError.pathIndex) break
      if (errors.has(item.sha)) {
        firstError = { pathIndex: item.pathIndex, error: errors.get(item.sha) }
        break
      }
      const entry = directories.get(item.sha).get(item.segments[index])
      if (!entry) continue
      const expected = index === item.segments.length - 1 ? "blob" : "tree"
      if (entry.type !== expected) {
        firstError = { pathIndex: item.pathIndex, error: new Refusal(`GitHub path collision at ${item.segments.slice(0, index + 1).join("/")}. Rename the conflicting path before publishing.`) }
        break
      }
      if (index + 1 < item.segments.length) nextActive.push({ ...item, sha: entry.sha })
    }
    if (firstError && nextActive.length === 0) throw firstError.error
    active = nextActive
  }
  if (firstError) throw firstError.error
}

export async function publishGithubSkill(folder, { login, github: repo, yes, pr, direct }) {
  const target = parseGithubTarget({ login, repo })
  const tree = Object.entries({ "SKILL.md": folder.body, ...folder.files }).map(([file, content]) => ({
    path: `skills/${folder.name}/${file}`, type: "blob", mode: "100644", content,
  }))
  const paths = tree.map(entry => entry.path)
  if (pr && direct) throw new Refusal("Choose either --pr or --direct.")
  const mode = direct ? "direct" : pr ? "pr" : "branch"
  if (!yes) return { preview: true, repo, login, paths, mode }
  const { read, verified, checkRepository, latestCommit, directory } = githubReader(target, runGh)
  await verified()
  const repository = await read(api(`repos/${repo}`))
  checkRepository(repository?.full_name)
  const defaultBranch = repository.default_branch
  if (typeof defaultBranch !== "string" || !defaultBranch) throw new Refusal("GitHub did not return a default branch.")
  const base = await latestCommit(defaultBranch)
  const baseTree = base.commit?.tree?.sha
  await checkPublishPaths(paths, baseTree, directory)
  const write = (path, body, method = "POST") => {
    const args = ["api", "--hostname", "github.com", "--method", method, "--input", "-", `repos/${repo}/${path}`]
    const result = spawnSync("gh", args, { env: ghEnvironment(), input: JSON.stringify(body), encoding: "utf8", timeout: 30_000 })
    if (result.status !== 0) {
      const status = /\(HTTP (\d{3})\)/.exec(result.stderr)?.[1]
      if (status === "429" || /rate limit/i.test(result.stderr)) throw new Refusal(`GitHub refused to write ${path} in ${repo} because of a rate limit. Wait before retrying.`)
      if (status?.startsWith("4")) throw new Refusal(`GitHub could not write ${path} in ${repo}. Check your access and the branch rules.`)
      throw new Refusal(`GitHub did not confirm writing ${path} in ${repo} (${status ? `HTTP ${status}` : "no answer"}). Check the connection and the repository before retrying.`)
    }
    return JSON.parse(result.stdout)
  }
  const snapshot = write("git/trees", { base_tree: baseTree, tree })
  if (snapshot.sha === baseTree) return { repo, mode, paths, unchanged: true }
  const title = `feat(skills): publish ${folder.name}`
  const { sha } = write("git/commits", { tree: snapshot.sha, parents: [base.sha], message: title })
  const basePath = defaultBranch.split("/").map(encodeURIComponent).join("/")
  const origin = `https://github.com/${repo}`
  if (mode === "direct") {
    write(`git/refs/heads/${basePath}`, { sha, force: false }, "PATCH")
    return { repo, mode, branch: defaultBranch, sha, paths, url: `${origin}/commit/${sha}` }
  }
  const branch = `everyplace/${folder.name}-${sha.slice(0, 12)}`
  write("git/refs", { ref: `refs/heads/${branch}`, sha })
  const compare = `${origin}/compare/${basePath}...${branch}`
  if (mode === "branch") return { repo, mode, branch, sha, paths, url: compare }
  try {
    const { number } = write("pulls", { head: branch, base: defaultBranch, title })
    return { repo, mode, branch, sha, paths, url: `${origin}/pull/${number}` }
  } catch (error) {
    const reason = error instanceof Refusal ? error.message : "Couldn't confirm the pull request."
    throw new Refusal(`Published to ${branch}. ${reason} Continue at ${compare}`)
  }
}

function githubHandlers(target, allowed, run, account) {
  const { read, verified, checkRepository, checkRepositoryLink, latestCommit, gitObject, directory } = githubReader(target, run, new Map(), account)
  // gh follows the redirect of a moved repository, and an empty page names no repository to compare.
  async function checkEmptyPage(items) {
    if (items.length === 0) checkRepository((await read(api(`repos/${target.repo}`, "{full_name}"))).full_name)
  }
  function pullSummary(pull) {
    checkRepository(pull.base?.repo?.full_name)
    return summaryFields(pull)
  }
  function summaryFields(pull) {
    const { number, title, state, draft } = pull
    if (!positiveInteger(number) || !["open", "closed"].includes(state)) throw new Refusal("GitHub returned an unexpected pull request.")
    return { number, title: text(title), state: pull.merged ? "merged" : state, draft: draft === true, url: `https://github.com/${target.repo}/pull/${number}` }
  }
  function issueSummary(issue) {
    checkRepositoryLink(issue.repository_url, "api.github.com", "repos/")
    return {
      number: issue.number, title: text(issue.title), state: issue.state, stateReason: issue.state_reason ?? null, author: issue.user?.login ?? null, labels: issue.labels.map(label => label.name),
      comments: issue.comments, createdAt: issue.created_at, updatedAt: issue.updated_at, url: issue.html_url,
    }
  }
  // An issue can be referenced from a repository the account sees but the operator did not configure. Only the count of those is told.
  function timelineEntry({ event, actor, created_at: at, body, source }) {
    const by = actor?.login ?? null
    if (event === "commented") return { type: "comment", by, at, body: prose(body) }
    if (event === "closed" || event === "reopened") return { type: event, by, at }
    if (event !== "cross-referenced") return null
    const { repository_url: link, number, title, state, html_url: url, pull_request: pull } = source.issue
    const repo = allowedRepo(allowed, link?.replace("https://api.github.com/repos/", "") ?? "")
    if (!repo) return { hidden: true }
    return { type: pull ? "pull" : "issue", by, at, repo, number, title: text(title), state: pull?.merged_at ? "merged" : state, url }
  }
  async function failedCheck({ id, name, app, conclusion, html_url: url, output }) {
    let annotations = []
    let annotationError
    if (output?.annotations_count > 0) {
      try {
        annotations = await read(api(`repos/${target.repo}/check-runs/${id}/annotations?per_page=20`, "map({path, start_line, annotation_level, message: .message[:500]})"))
      } catch (error) {
        if (!(error instanceof Refusal)) throw error
        annotationError = error.message
      }
    }
    return {
      name: text(name), app: text(app?.name), conclusion, url, title: text(output?.title), summary: prose(output?.summary),
      annotationError, annotations: annotationError ? null : annotations.map(item => ({ path: item.path, line: item.start_line, level: item.annotation_level, message: text(item.message) })),
    }
  }
  return {
    async github_open_pulls({ page = 1 } = {}) {
      await verified()
      const pulls = await read(api(`repos/${target.repo}/pulls?state=open&per_page=20&page=${page}`, `map(${PULL_FIELDS})`))
      await checkEmptyPage(pulls)
      return pulls.map(pullSummary)
    },
    async github_search_pulls({ title, page = 1 }) {
      await verified()
      const q = `repo:${target.repo} is:pr in:title "${title.trim()}"`
      const query = new URLSearchParams({ q, per_page: "20", page: String(page) })
      const data = await read(api(`search/issues?${query}`,
        "{total_count, incomplete_results, items: [.items[] | {repository_url, number, title, state, draft, pull_request}]}",
      ))
      await checkEmptyPage(data.items)
      const pulls = data.items.map(item => {
        checkRepositoryLink(item.repository_url, "api.github.com", "repos/")
        if (!item.pull_request) throw new Refusal("GitHub returned an issue instead of a pull request.")
        return summaryFields({ ...item, merged: !!item.pull_request.merged_at })
      })
      return { total: data.total_count, incomplete: data.incomplete_results || data.total_count > 1000, pulls }
    },
    async github_pull({ number }) {
      await verified()
      const pull = await read(api(`repos/${target.repo}/pulls/${number}`, PULL_FIELDS))
      const summary = pullSummary(pull)
      const headSha = pull.head?.sha
      if (summary.number !== number || !gitSha(headSha)) throw new Refusal("GitHub returned an unexpected pull request.")
      const { total_count: total, check_runs: runs } = await read(api(
        `repos/${target.repo}/commits/${headSha}/check-runs?filter=latest&per_page=100`,
        CHECK_FIELDS,
      ))
      if (!Number.isSafeInteger(total) || !Array.isArray(runs) || total < runs.length) throw new Refusal("GitHub returned an unexpected check count.")
      const checks = { total, truncated: total > runs.length, pending: 0, conclusions: {} }
      for (const run of runs) {
        checkRepositoryLink(run.url, "api.github.com", "repos/")
        if (run.head_sha !== headSha) throw new Refusal("GitHub returned checks for a different commit.")
        if (run.status !== "completed") checks.pending++
        else {
          const key = CHECK_CONCLUSIONS.has(run.conclusion) ? run.conclusion : "other"
          checks.conclusions[key] = (checks.conclusions[key] ?? 0) + 1
        }
      }
      const failed = runs.filter(run => run.status === "completed" && !PASSING.has(run.conclusion)).slice(0, MAX_FAILED_CHECKS)
      return { ...summary, headSha, checks, failed: await Promise.all(failed.map(failedCheck)) }
    },
    async github_open_issues({ page = 1 } = {}) {
      await verified()
      const query = new URLSearchParams({ q: `repo:${target.repo} is:issue is:open`, sort: "created", per_page: "20", page: String(page) })
      const data = await read(api(`search/issues?${query}`,
        "{total_count, incomplete_results, items: [.items[] | {repository_url, number, title, state, state_reason, html_url, user: {login: .user.login}, labels: [.labels[] | {name}], comments, created_at, updated_at}]}",
      ))
      await checkEmptyPage(data.items)
      return { total: data.total_count, incomplete: data.incomplete_results || data.total_count > 1000, issues: data.items.map(issueSummary) }
    },
    async github_issue({ number, page = 1 }) {
      await verified()
      const issue = await read(api(`repos/${target.repo}/issues/${number}`,
        `{repository_url, number, title, state, state_reason, html_url, user: {login: .user.login}, labels: [.labels[] | {name}], comments, created_at, updated_at, body: .body[:${MAX_PROSE + 1}], pull_request}`,
      ))
      const summary = issueSummary(issue)
      if (issue.pull_request) throw new Refusal("This number belongs to a pull request. Use github_pull.")
      const events = await read(api(`repos/${target.repo}/issues/${number}/timeline?per_page=30&page=${page}`,
        `map({event, created_at, body: .body[:${MAX_PROSE + 1}], actor: {login: .actor.login}, source: {issue: (.source.issue | {repository_url, number, title, state, html_url, pull_request})}})`,
      ))
      const timeline = events.map(timelineEntry).filter(Boolean)
      return {
        ...summary, body: prose(issue.body), timeline: timeline.filter(entry => !entry.hidden),
        hiddenReferences: timeline.filter(entry => entry.hidden).length, more: events.length === 30,
      }
    },
    async github_runs({ event, page = 1 } = {}) {
      await verified()
      const query = new URLSearchParams({ ...(event && { event }), per_page: "50", page: String(page) })
      const data = await read(api(`repos/${target.repo}/actions/runs?${query}`,
        "{total_count, workflow_runs: [.workflow_runs[] | {id, url, name, event, head_branch, head_sha, status, conclusion, run_attempt, created_at, run_started_at, updated_at}]}",
      ))
      await checkEmptyPage(data.workflow_runs)
      return {
        total: data.total_count,
        runs: data.workflow_runs.map(run => {
          checkRepositoryLink(run.url, "api.github.com", "repos/")
          return {
            id: run.id, workflow: text(run.name), event: run.event, branch: text(run.head_branch), headSha: run.head_sha, status: run.status, conclusion: run.conclusion,
            attempt: run.run_attempt, createdAt: run.created_at, startedAt: run.run_started_at, updatedAt: run.updated_at,
          }
        }),
      }
    },
    async github_run_jobs({ run, page = 1 }) {
      await verified()
      const data = await read(api(`repos/${target.repo}/actions/runs/${run}/jobs?per_page=30&page=${page}`,
        "{total_count, jobs: [.jobs[] | {id, url, name, status, conclusion, started_at, completed_at, steps: [.steps[]? | {name, conclusion, started_at, completed_at}]}]}",
      ))
      await checkEmptyPage(data.jobs)
      return {
        total: data.total_count,
        jobs: data.jobs.map(job => {
          checkRepositoryLink(job.url, "api.github.com", "repos/")
          return {
            id: job.id, name: text(job.name), status: job.status, conclusion: job.conclusion, startedAt: job.started_at, completedAt: job.completed_at, seconds: seconds(job),
            steps: job.steps.map(step => ({ name: text(step.name), conclusion: step.conclusion, seconds: seconds(step) })),
          }
        }),
      }
    },
    async github_read_file({ path }) {
      await verified()
      const commit = await latestCommit()
      let sha = commit.commit?.tree?.sha
      const segments = path.split("/")
      for (const [index, segment] of segments.entries()) {
        const tree = await directory(sha)
        const entry = tree.find((item) => item.path === segment)
        const leaf = index === segments.length - 1
        const matches = leaf
          ? entry?.type === "blob" && (entry.mode === "100644" || entry.mode === "100755")
          : entry?.type === "tree" && entry.mode === "040000"
        if (!matches) throw new Refusal("This path is not a plain file.")
        if (leaf && entry.size > MAX_FILE_BYTES) throw new Refusal("This file is larger than 64 KiB.")
        sha = entry.sha
      }
      const data = await gitObject("blobs", sha)
      if (data.encoding !== "base64" || typeof data.content !== "string") throw new Refusal("This file is not small UTF-8 text.")
      if (data.size > MAX_FILE_BYTES) throw new Refusal("This file is larger than 64 KiB.")
      const bytes = Buffer.from(data.content, "base64")
      if (bytes.length > MAX_FILE_BYTES || bytes.length !== data.size || bytes.includes(0)) throw new Refusal("This file is not small UTF-8 text.")
      try {
        return { path, size: bytes.length, content: UTF8_DECODER.decode(bytes) }
      } catch {
        throw new Refusal("This file is not small UTF-8 text.")
      }
    },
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
      const commit = await latestCommit()
      return { sha: text(commit.sha, 64), subject: text(commit.commit?.message?.split("\n")[0]), date: text(commit.commit?.author?.date), url: text(commit.html_url) }
    },
  }
}

export async function serveGithub({ login, repo, files = [], input = process.stdin, output = process.stdout, run = runGh }) {
  const allowed = parseRepos(login, [repo].flat())
  const paths = parseFiles(files)
  if (paths.length > 0 && allowed.repos.length === 0) throw new Error("Run everyplace github --login <github login> --repo <owner/name> --file <relative/path>. --file reads the first exact repository.")
  const tools = githubTools(allowed, paths)
  const identity = githubReader({ login }, run).identity
  let account
  // Keep old readers pinned while overlapping calls finish, including quota probes and Git object fetches.
  async function handlersFor(repo) {
    const token = (await run(["auth", "token", "--hostname", "github.com"]).catch(() => "")).trim()
    if (!token) throw new Refusal("GitHub CLI is unavailable, not signed in to github.com, or could not read this.")
    if (token !== account?.token) account = { token, until: 0, handlers: new Map(), probes: new Map() }
    const cached = account.handlers.get(repo)
    if (cached) return cached
    const handlers = githubHandlers({ login, repo }, allowed, run, account)
    if (allowed.repos.includes(repo)) account.handlers.set(repo, handlers)
    return handlers
  }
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
      return ok({ protocolVersion: VERSIONS.includes(asked) ? asked : VERSIONS[0], capabilities: { tools: {} }, serverInfo: { name: "everyplace-github", version: "0.0.0" } })
    }
    if (method === "ping") return ok({})
    if (method === "tools/list") return ok({ tools })
    if (method !== "tools/call") return failure(id, -32601, "Method not found.")
    const args = params?.arguments
    const tool = tools.find(tool => tool.name === params?.name)
    if (!tool) return failure(id, -32602, "Unknown tool.")
    const problem = argumentProblem(tool.inputSchema, args)
    if (problem) return failure(id, -32602, problem)
    const repo = args?.repo === undefined ? allowed.repos[0] : allowedRepo(allowed, args.repo)
    if (args?.repo !== undefined && !repo) return failure(id, -32602, `Choose one of these for repo: ${allowed.choices.join(", ")}.`)
    try {
      const result = tool.name === "github_identity" ? await identity() : await (await handlersFor(repo))[tool.name](args)
      return ok({ content: [{ type: "text", text: JSON.stringify(result) }] })
    } catch (error) {
      const message = error instanceof Refusal ? error.message : "The GitHub read failed."
      const structuredContent = error instanceof PermissionDenied ? { code: "GITHUB_PERMISSION_DENIED", message } : undefined
      return ok({ isError: true, structuredContent, content: [{ type: "text", text: message }] })
    }
  }

  let writeChain = Promise.resolve()
  const writeLine = (payload) => {
    const data = JSON.stringify(payload) + "\n"
    const next = writeChain.then(() => new Promise((resolve, reject) => {
      let flushed = false
      let drained = false
      const cleanup = () => {
        output.off("drain", onDrain)
        output.off("error", onError)
        output.off("close", onClose)
      }
      const finish = () => {
        if (!flushed || !drained) return
        cleanup()
        resolve()
      }
      const onDrain = () => { drained = true; finish() }
      const onError = (error) => { cleanup(); reject(error) }
      const onClose = () => { cleanup(); resolve() }
      output.once("error", onError)
      output.once("close", onClose)
      const ok = output.write(data, (error) => {
        if (error) return reject(error)
        flushed = true
        finish()
      })
      if (ok) {
        drained = true
        finish()
      } else {
        output.once("drain", onDrain)
      }
    }))
    writeChain = next.catch(() => {})
    return next
  }

  const lines = jsonLines(input)
  const running = new Set()
  let streamError
  const start = (work) => {
    const task = work().catch((error) => {
      streamError ??= error
      lines.close()
    }).finally(() => running.delete(task))
    running.add(task)
    return task
  }
  const alone = async (work) => {
    await Promise.all(running)
    if (!streamError) await start(work)
  }
  const dispatch = async (message) => {
    const reply = await handle(message)
    if (reply) await writeLine(reply)
  }
  const overlaps = (message) => Boolean(
    message && typeof message === "object" && !Array.isArray(message)
    && message.jsonrpc === "2.0" && message.id !== undefined
    && message.method === "tools/call" && tools.some((tool) => tool.name === message.params?.name),
  )

  for await (const line of lines) {
    if (streamError) break
    if (!line.trim()) continue
    let message
    try {
      message = JSON.parse(line)
    } catch {
      await alone(() => writeLine(failure(null, -32700, "Parse error.")))
      continue
    }
    if (overlaps(message)) {
      if (running.size >= MAX_IN_FLIGHT) await Promise.race(running)
      if (!streamError) start(() => dispatch(message))
    } else {
      await alone(() => dispatch(message))
    }
  }
  await Promise.all(running)
  if (streamError) throw streamError
  return 0
}
