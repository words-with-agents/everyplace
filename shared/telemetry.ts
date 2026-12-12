import * as v from "valibot"

export const views = ["signin", "home", "skills", "add-skill", "connections", "teleproxy", "scripts", "instructions", "computers", "usage", "doctor", "feedback"] as const
export const browserEvent = v.strictObject({
  view: v.picklist(views),
  action: v.picklist(["view", "vue_error", "script_error", "unhandled_rejection"]),
  errorType: v.optional(v.picklist(["Error", "TypeError", "SyntaxError", "RangeError", "ReferenceError", "NetworkError", "Other"])),
})
export type BrowserEvent = v.InferOutput<typeof browserEvent>
