// What the Add skill modal and the Source tab call. npm and GitHub go through GET /api/import; a skill index
// sits on any host, so the browser reads it directly, without cookies, and only when that host allows it (CORS).
import { checkDigest, formatSource, ImportError, indexEntries, LIMITS, parseSource, readLimited, skillName, skillsInArchive, type ImportedSkill } from "../../shared/skill-import.ts"

const INDEX_PATHS = ["/.well-known/agent-skills/index.json", "/.well-known/skills/index.json"]
const IMPORT_CONCURRENCY = 6

async function mapConcurrent<T, R>(
  items: readonly T[],
  limit: number,
  worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  if (!items.length) return []
  const results: R[] = []
  let next = 0
  let failed = false
  const run = async () => {
    while (!failed && next < items.length) {
      const index = next++
      try {
        results[index] = await worker(items[index]!, index)
      } catch (error) {
        failed = true
        throw error
      }
    }
  }
  await Promise.all(Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, run))
  return results
}

/** Saves a batch of skills with bounded concurrency, keeping the failure count and last created item in batch order. */
export async function saveSkillBatch<T, R>(
  batch: readonly T[],
  saveOne: (skill: T) => Promise<R>,
  concurrency = IMPORT_CONCURRENCY,
): Promise<{ failed: number; last: R | undefined }> {
  type Outcome = { ok: true; item: R } | { ok: false }
  const outcomes = await mapConcurrent<T, Outcome>(batch, concurrency, async (skill): Promise<Outcome> => {
    try {
      return { ok: true, item: await saveOne(skill) }
    } catch {
      return { ok: false }
    }
  })
  let failed = 0
  let last: R | undefined
  for (const outcome of outcomes) {
    if (outcome.ok) last = outcome.item
    else failed++
  }
  return { failed, last }
}

/** The index files to try for an `index:` address: the file itself, or both well-known paths under it. */
export function indexCandidates(url: string) {
  const at = new URL(url)
  if (at.pathname.endsWith(".json")) return [at.toString()]
  const base = at.pathname.replace(/\/+$/, "")
  return INDEX_PATHS.map((path) => new URL(`${base}${path}`, at.origin).toString())
}

type Fetch = typeof fetch

async function download(url: string, limit: number, what: string, fetcher: Fetch) {
  let response: Response
  try {
    response = await fetcher(url, { credentials: "omit", mode: "cors", redirect: "follow", referrerPolicy: "no-referrer" })
  } catch {
    // Browsers hide why a cross-origin request failed; a missing CORS header is by far the usual cause.
    throw new ImportError(`${new URL(url).host} doesn't let browsers read ${what} (no CORS header), or it can't be reached. Download the SKILL.md and use Upload instead.`, 502)
  }
  if (!response.ok) throw new ImportError(`${what} answered ${response.status}.`, response.status === 404 ? 404 : 502)
  if (new URL(response.url || url).protocol !== "https:") throw new ImportError(`${what} redirected away from https.`, 422)
  return readLimited(response.body, limit, what)
}

export async function importIndex(address: string, fetcher: Fetch = fetch): Promise<ImportedSkill[]> {
  const source = parseSource(`index:${address}`)
  const urls = indexCandidates(source.kind === "index" ? source.url : address)
  let index: unknown
  let indexUrl = ""
  let failure: ImportError | undefined
  for (const url of urls) {
    try {
      const text = new TextDecoder().decode(await download(url, LIMITS.index, "the skill index", fetcher))
      index = JSON.parse(text)
      indexUrl = url
      break
    } catch (error) {
      failure = error instanceof ImportError ? error : new ImportError(`${url} isn't a JSON skill index.`, 422)
    }
  }
  if (!indexUrl) throw failure ?? new ImportError("No skill index found there.", 404)

  const stored = `index:${indexUrl}`
  const entries = indexEntries(index, indexUrl)
  const loaded = await mapConcurrent<typeof entries[number], ImportedSkill | undefined>(entries, IMPORT_CONCURRENCY, async (entry) => {
    if (entry.type === "archive") {
      const data = await download(entry.url, LIMITS.download, `the archive of ${entry.name}`, fetcher)
      await checkDigest(data, entry.digest, entry.name)
      if (data[0] === 0x50 && data[1] === 0x4b) throw new ImportError(`${entry.name} is a zip archive; Everyplace reads tar and .tar.gz.`, 422)
      const [skill] = await skillsInArchive(data, { base: "", stripTop: false, source: () => stored })
      const name = skill && skillName(skill.body, entry.name)
      return skill && name ? { ...skill, name } : undefined
    }
    const data = await download(entry.url, LIMITS.skillFile, `the SKILL.md of ${entry.name}`, fetcher)
    if (entry.type === "skill-md") await checkDigest(data, entry.digest, entry.name)
    const body = new TextDecoder().decode(data)
    const name = skillName(body, entry.name)
    return { name, body, source: stored }
  })
  const skills = new Map<string, ImportedSkill>()
  for (const skill of loaded) {
    if (skill && !skills.has(skill.name)) skills.set(skill.name, skill)
  }
  return [...skills.values()]
}

/** Previews the skills at `npm:`, `github:` or `index:`, for the modal or a refresh. */
export async function importSkills(input: string): Promise<ImportedSkill[]> {
  const source = parseSource(input)
  if (source.kind === "index") return importIndex(source.url)
  const result = await $fetch<{ skills: ImportedSkill[] }>("/api/import", { query: { source: formatSource(source) } })
  return result.skills
}

/** The message to show for a failed import: ours as written, the server's from its JSON body. */
export function importFailure(error: unknown) {
  if (error instanceof ImportError) return error.message
  const message = (error as { data?: { message?: unknown } })?.data?.message
  return typeof message === "string" && message ? message : "Couldn't read that source. Check the name and that it's public."
}
