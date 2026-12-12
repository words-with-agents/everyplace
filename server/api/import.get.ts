import { requireRateLimit } from "vite-hub/rate-limit"
import { defineHandler, getQuery, HTTPError } from "h3"
import { ImportError, parseSource } from "../../shared/skill-import.ts"
import { importGithub, importNpm } from "../utils/skill-sources.ts"
import { requireUser } from "../utils/user"

// Previews skills from npm or GitHub; nothing is saved. Skill indexes live on arbitrary hosts, so the
// browser fetches those itself (app/utils/skill-import.ts) and the Worker never requests a URL a user typed.
export default defineHandler(async (event) => {
  await requireUser(event)
  await requireRateLimit(event, "import-skills", { limit: 20, window: "1m" })
  const raw = getQuery(event).source
  if (typeof raw !== "string" || raw.length > 500) throw new HTTPError({ status: 400, message: "Pass one source, like npm:package." })
  try {
    const source = parseSource(raw)
    if (source.kind === "index") throw new ImportError("Skill indexes are read by your browser. Reload Loadout and try again.")
    const skills = source.kind === "npm" ? await importNpm(source) : await importGithub(source)
    return { skills }
  } catch (error) {
    if (error instanceof ImportError) throw new HTTPError({ status: error.status, message: error.message })
    throw error
  }
})
