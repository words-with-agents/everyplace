import { parseSource } from "../../shared/skill-import.ts"

export function skillSource(skill: { source: string; shared?: boolean }) {
  const { source } = skill
  if (source.startsWith("org:")) return source.slice(4)
  if (skill.shared) return "Shared with me"
  if (!source) return "Written here"
  if (source.startsWith("file:")) return "Imported files"
  try {
    const origin = parseSource(source)
    if (origin.kind === "github") return origin.owner + "/" + origin.repo
    if (origin.kind === "npm") return origin.name
    return new URL(origin.url).hostname
  } catch {
    // Older imports may have a source label rather than a refreshable address.
    return source
  }
}
