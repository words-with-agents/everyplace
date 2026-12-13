import { HTTPError } from "h3"
import { requireRateLimit, type RateLimitRequestEvent } from "vite-hub/rate-limit"
import { ImportError, parseSource } from "../../shared/skill-import.ts"
import { importGithub, importNpm } from "./skill-sources.ts"

export async function previewSkills(event: RateLimitRequestEvent, userId: string, raw: unknown) {
  await requireRateLimit(event, "import-skills", { limit: 20, window: "1m", key: userId })
  if (typeof raw !== "string" || raw.length > 500) throw new HTTPError({ status: 400, message: "Pass one source, like npm:package." })
  try {
    const source = parseSource(raw)
    if (source.kind === "index") throw new ImportError("Skill indexes are read by your browser. Reload Everyplace and try again.")
    const skills = source.kind === "npm" ? await importNpm(source) : await importGithub(source)
    return { skills }
  } catch (error) {
    if (error instanceof ImportError) throw new HTTPError({ status: error.status, message: error.message })
    throw error
  }
}
