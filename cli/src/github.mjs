import { execFile, spawnSync } from "node:child_process"
import { promisify } from "node:util"
import { createInterface } from "node:readline"

const LOGIN = /^[A-Za-z0-9][A-Za-z0-9-]{0,38}$/
const SEGMENT = /^(?!\.{1,2}$)[A-Za-z0-9_.-]{1,100}$/
const VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"]
const NO_ARGUMENTS = { type: "object", properties: {}, additionalProperties: false }
const READ_ONLY = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true }

const CHECK_CONCLUSIONS = new Set(["success", "failure", "neutral", "cancelled", "skipped", "timed_out", "action_required", "stale", "startup_failure"])
const PULL_FIELDS = "{number, title, state, draft, merged, base: {repo: {full_name: .base.repo.full_name}}, head: {sha: .head.sha}}"
const POSITIVE_INTEGER = { type: "integer", minimum: 1 }
const positiveInteger = value => Number.isSafeInteger(value) && value > 0
const MAX_FILE_BYTES = 64 * 1024
const MAX_GIT_OBJECTS = 256
const MAX_IN_FLIGHT = 4
const UTF8_DECODER = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true })

const TOOLS = [
  { name: "github_identity", description: "Show which github.com account the GitHub CLI is signed in as, and whether it is the expected one.", inputSchema: NO_ARGUMENTS, annotations: { title: "GitHub account", ...READ_ONLY } },
  { name: "github_repo", description: "Read metadata of the one pinned repository, after the signed-in account matches the expected one.", inputSchema: NO_ARGUMENTS, annotations: { title: "Repository details", ...READ_ONLY } },
  { name: "github_last_commit", description: "Read the latest commit of the one pinned repository, after the signed-in account matches the expected one.", inputSchema: NO_ARGUMENTS, annotations: { title: "Latest commit", ...READ_ONLY } },
  {
    name: "github_open_pulls",
    description: "List open pull requests (PRs) in the pinned repository, newest first. Pages start at 1 and contain up to 20 results.",
    inputSchema: { type: "object", properties: { page: POSITIVE_INTEGER }, additionalProperties: false },
    annotations: { title: "Open pull requests", ...READ_ONLY },
  },
  {
    name: "github_pull",
    description: "Read a pull request (PR) in the pinned repository and count checks on its latest commit. Counts cover up to 100 check runs. Check truncated before relying on them.",
    inputSchema: { type: "object", properties: { number: POSITIVE_INTEGER }, required: ["number"], additionalProperties: false },
    annotations: { title: "Pull request and checks", ...READ_ONLY },
  },
  {
    name: "github_search_pulls",
    description: "Search open and closed pull requests (PRs) in the pinned repository for a phrase in their titles. Use letters, numbers, spaces and punctuation from ._()-:!,?'. Up to 50 pages of 20 summaries.",
    inputSchema: { type: "object", properties: { title: { type: "string", minLength: 1, maxLength: 100 }, page: { ...POSITIVE_INTEGER, maximum: 50 } }, required: ["title"], additionalProperties: false },
    annotations: { title: "Search pull request titles", ...READ_ONLY },
  },
]

class Refusal extends Error {}

function parseFiles(files) {
  const paths = [...new Set(files)]
  if (paths.some((path) => typeof path !== "string" || path.length > 300 || !path.split("/").every((segment) => SEGMENT.test(segment)))) {
    throw new Error("Run everyplace github --login <github login> --repo <owner/name> [--file <relative/path>].")
  }
  return paths
}

function parseGithubTarget({ login, repo }) {
  const [owner, name, extra] = typeof repo === "string" ? repo.split("/") : []
  if (typeof login !== "string" || !LOGIN.test(login) || extra !== undefined || !LOGIN.test(owner ?? "") || !SEGMENT.test(name ?? "")) {
    throw new Error("Run everyplace github --login <github login> --repo <owner/name>.")
  }
  return { login, repo: `${owner}/${name}` }
}

const runFile = promisify(execFile)
function ghEnvironment() {
  const env = { ...process.env, GH_PROMPT_DISABLED: "1", GH_NO_UPDATE_NOTIFIER: "1", NO_COLOR: "1" }
  for (const name of ["GH_HOST", "GH_REPO", "GH_DEBUG", "DEBUG", "GH_PAGER", "PAGER", "GH_ENTERPRISE_TOKEN", "GITHUB_ENTERPRISE_TOKEN"]) delete env[name]
  return env
}

async function runGh(args) {
  const { stdout } = await runFile("gh", args, { env: ghEnvironment(), timeout: 15_000 })
  return stdout
}

const api = (path, filter) => ["api", "--hostname", "github.com", "--method", "GET", ...(filter ? ["--jq", filter] : []), path]
const text = (value, max = 500) => (typeof value === "string" ? value.slice(0, max) : null)
const gitSha = (value) => typeof value === "string" && /^[a-f0-9]{40}$/.test(value)

function githubReader(target, run, objectCache) {
  // A used-up quota fails every REST read while the sign-in is fine. The status comes first, so a gateway can tell it from a sign-in problem.
  // Search has a quota of its own, so its reset time is read from there and never from the one for other reads.
  const quota = async (search) => {
    let left
    try {
      // GitHub does not count this read against the quota.
      left = JSON.parse(await run(api("rate_limit", `.resources.${search ? "search" : "core"} | {remaining, reset}`)))
    } catch {}
    const until = left?.remaining === 0 && Number.isSafeInteger(left.reset)
      ? `is used up until ${new Date(left.reset * 1000).toISOString().slice(11, 16)} UTC`
      : "is limited for a few minutes"
    const other = search ? "other reads have their own quota" : "GraphQL has its own quota"
    return new Refusal(`429: GitHub's ${search ? "search" : "REST"} quota for this account ${until}. The sign-in is fine, and ${other}.`)
  }
  const read = async (args) => {
    try {
      return JSON.parse(await run(args))
    } catch (error) {
      if (/rate limit/i.test(error?.stderr)) throw await quota(args.at(-1).startsWith("search/"))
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
    if (!commit) throw new Refusal("The pinned repository has no commits.")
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

export async function serveGithub({ login, repo, files = [], input = process.stdin, output = process.stdout, run = runGh }) {
  const target = parseGithubTarget({ login, repo })
  const paths = parseFiles(files)
  const { read, identity, verified, checkRepository, checkRepositoryLink, latestCommit, gitObject, directory } = githubReader(target, run, new Map())
  function pullSummary(pull) {
    checkRepository(pull.base?.repo?.full_name)
    return summaryFields(pull)
  }
  function summaryFields(pull) {
    const { number, title, state, draft } = pull
    if (!positiveInteger(number) || !["open", "closed"].includes(state)) throw new Refusal("GitHub returned an unexpected pull request.")
    return { number, title: text(title), state: pull.merged ? "merged" : state, draft: draft === true, url: `https://github.com/${target.repo}/pull/${number}` }
  }
  const handlers = {
    async github_open_pulls({ page = 1 } = {}) {
      await verified()
      const pulls = await read(api(`repos/${target.repo}/pulls?state=open&per_page=20&page=${page}`, `map(${PULL_FIELDS})`))
      return pulls.map(pullSummary)
    },
    async github_search_pulls({ title, page = 1 }) {
      await verified()
      const q = `repo:${target.repo} is:pr in:title "${title.trim()}"`
      const query = new URLSearchParams({ q, per_page: "20", page: String(page) })
      const data = await read(api(`search/issues?${query}`,
        "{total_count, incomplete_results, items: [.items[] | {repository_url, number, title, state, draft, pull_request}]}",
      ))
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
        "{total_count, check_runs: [.check_runs[] | {url, head_sha, status, conclusion}]}",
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
      return { ...summary, headSha, checks }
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
      const commit = await latestCommit()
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
      return ok({ protocolVersion: VERSIONS.includes(asked) ? asked : VERSIONS[0], capabilities: { tools: {} }, serverInfo: { name: "everyplace-github", version: "0.0.0" } })
    }
    if (method === "ping") return ok({})
    if (method === "tools/list") return ok({ tools })
    if (method !== "tools/call") return failure(id, -32601, "Method not found.")
    const args = params?.arguments
    if (typeof params?.name !== "string" || !tools.some((tool) => tool.name === params.name)) return failure(id, -32602, "Unknown tool.")
    const keys = args && typeof args === "object" && !Array.isArray(args) ? Object.keys(args) : null
    if (params.name === "github_read_file") {
      if (keys?.length !== 1 || keys[0] !== "path" || !paths.includes(args.path)) return failure(id, -32602, "Choose one of the allowed paths.")
    } else if (params.name === "github_pull") {
      if (keys?.length !== 1 || keys[0] !== "number" || !positiveInteger(args.number)) return failure(id, -32602, "Choose a positive pull request number.")
    } else if (params.name === "github_search_pulls") {
      if (!keys || keys.some(key => key !== "title" && key !== "page") || typeof args.title !== "string" ||
          !args.title.trim() || !/^[\p{L}\p{N} ._():!,?'-]{1,100}$/u.test(args.title) ||
          (args.page !== undefined && (!positiveInteger(args.page) || args.page > 50))) {
        return failure(id, -32602, "Use a title phrase of 1–100 characters and a page from 1 to 50.")
      }
    } else if (params.name === "github_open_pulls") {
      if (args !== undefined && (!keys || keys.some(key => key !== "page" || !positiveInteger(args.page)))) return failure(id, -32602, "Choose a positive page number.")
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

  const lines = createInterface({ input, crlfDelay: Infinity })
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
