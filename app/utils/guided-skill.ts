import type { CatalogApp } from "./connection-catalog"

const custom = { icon: "i-lucide-plus", title: "Create your own", text: "", inputs: [], outputs: [] }
export const examples = [
  { icon: "i-lucide-list-checks", title: "Turn meeting notes into tasks", text: "Pull out what was decided, who does what, and by when. If a task has no owner, say so.",
    inputs: ["Granola"], outputs: ["Linear", "Gmail"], check: "Every task has an owner or says it has none." },
  { icon: "i-lucide-mail", title: "Draft a reply to a customer", text: "Draft a reply in my tone. Take prices only from our pricing page. Never promise a date.",
    inputs: ["Gmail", "Notion"], outputs: ["Gmail"] },
  { icon: "i-lucide-calendar", title: "Sum up the week for the team", text: "Write what shipped, what slipped and what needs a decision. One short paragraph each.",
    inputs: ["Linear", "Slack"], outputs: ["Notion", "Slack"], check: "No task is listed twice." },
  { icon: "i-lucide-pencil", title: "Rewrite anything in plain English", text: "Rewrite it so a twelve-year-old understands. Keep every number and name.",
    inputs: ["Pasted text"], outputs: [] },
  { icon: "i-lucide-inbox", title: "Triage support requests", text: "Group requests by urgency. Suggest a next step for each one.",
    inputs: ["Gmail"], outputs: [] },
  custom,
]

export function newDraft(example: typeof examples[number] = custom) {
  return { title: example.text ? example.title : "", text: example.text, check: "", inputs: [] as CatalogApp[], outputs: [] as CatalogApp[], row: 1 }
}

export function instructions(draft: ReturnType<typeof newDraft>) {
  const names = (apps: CatalogApp[]) => apps.map(app => app.name).join(", ")
  return [
    draft.inputs.length ? "Start with: " + names(draft.inputs) : "",
    draft.text.trim(),
    draft.check.trim() && "Check first: " + draft.check.trim(),
    draft.outputs.length
      ? "Prepare the result for " + names(draft.outputs) + ". Show a preview and ask for approval before each external change."
      : "Return the result in chat.",
  ].filter(Boolean).join("\n\n")
}
