import { parseSource } from "../../shared/skill-import.ts"

export function skillSource(skill: { source: string; shared?: boolean }): { key: string; label: string; title?: string } {
  const { source } = skill
  if (source.startsWith("org:")) return { key: source, label: source.slice(4) }
  if (skill.shared) return { key: "shared", label: "Shared with me" }
  if (!source) return { key: "local", label: "Written here" }
  if (source.startsWith("file:")) return { key: "file", label: "Imported files" }
  try {
    const origin = parseSource(source)
    if (origin.kind === "github") {
      const label = `${origin.owner}/${origin.repo}`
      return { key: `github:${label}`, label }
    }
    if (origin.kind === "npm") return { key: `npm:${origin.name}`, label: origin.name }
    return { key: `index:${origin.url}`, label: new URL(origin.url).hostname, title: origin.url }
  } catch {
    // Older imports may have a source label rather than a refreshable address.
    return { key: `legacy:${source}`, label: source }
  }
}
