import type { Item } from "../../shared/workspace"
import { skillSlug } from "../../shared/skill-slug.ts"
import type { CatalogApp } from "./connection-catalog"
import { examples, instructions, newDraft } from "./guided-skill.ts"

type Draft = ReturnType<typeof newDraft>
export type Workflow = { draft: Draft; icon: string; item?: Pick<Item, "id" | "version"> }
interface AppRef { id: string; name: string }
interface WorkflowFields { inputs: AppRef[]; outputs: AppRef[]; check: string }
const reference = (a: AppRef) => ({ ...a, category: "Connections" })
const marker = "# everyplace-workflow: "

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function parseAppRefs(value: unknown): AppRef[] | undefined {
  if (!Array.isArray(value)) return
  const refs: AppRef[] = []
  for (const entry of value) {
    if (!isRecord(entry) || !Object.hasOwn(entry, "id") || !Object.hasOwn(entry, "name")) return
    if (typeof entry.id !== "string" || typeof entry.name !== "string") return
    refs.push({ id: entry.id, name: entry.name })
  }
  return refs
}

function parseWorkflowFields(raw: string): WorkflowFields | undefined {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return
  }
  if (!isRecord(parsed) || !Object.hasOwn(parsed, "inputs") || !Object.hasOwn(parsed, "outputs") || !Object.hasOwn(parsed, "check")) return
  if (typeof parsed.check !== "string") return
  const inputs = parseAppRefs(parsed.inputs)
  const outputs = parseAppRefs(parsed.outputs)
  if (!inputs || !outputs) return
  return { inputs, outputs, check: parsed.check }
}

// Only keep app references in the front matter. Setup addresses come from the current catalog.
export function workflowBody(draft: Draft) {
  const title = draft.title.trim()
  const refs = (apps: CatalogApp[]) => apps.map(({ id, name }) => ({ id, name }))
  const data = { inputs: refs(draft.inputs), outputs: refs(draft.outputs), check: draft.check.trim() }
  return ["---", "name: " + JSON.stringify(skillSlug(title)), "description: " + JSON.stringify(title),
    marker + JSON.stringify(data), "---", "", "# " + title, "", instructions(draft), ""].join("\n")
}

export function savedWorkflow(item: Pick<Item, "id" | "version" | "kind" | "name" | "body" | "source" | "shared" | "managed">): Workflow | undefined {
  if (item.kind !== "skill" || item.source || item.managed || item.shared) return
  const { body } = item
  if (!body.startsWith("---\n")) return
  const close = body.indexOf("\n---\n", 4)
  if (close < 0 || !body.slice(4, close).includes(marker)) return
  const match = body.match(/^# everyplace-workflow: (.+)\n---\n\n# (.+)\n\n([\s\S]+)\n$/m)
  if (!match) return
  const data = parseWorkflowFields(match[1]!)
  if (!data) return
  const { inputs, outputs, check } = data
  const parts = match[3]!.split("\n\n")
  if (inputs.length) parts.shift()
  parts.pop() // Destination
  if (check) parts.pop()
  const draft = { title: match[2]!, inputs: inputs.map(reference), outputs: outputs.map(reference), check, text: parts.join("\n\n"), row: 4 }
  // Never overwrite edits made outside the guided form.
  if (item.name !== skillSlug(draft.title) || workflowBody(draft) !== item.body) return
  return { draft, icon: "i-lucide-workflow", item: { id: item.id, version: item.version } }
}

function choice(name: string) {
  return reference({ id: name === "Pasted text" ? ":paste" : name.toLowerCase(), name })
}
export const recommended: Workflow[] = examples.filter(example => example.text).map(example => ({
  icon: example.icon,
  draft: { ...newDraft(example), inputs: example.inputs.map(choice), outputs: example.outputs.map(choice), check: example.check ?? "" },
}))
