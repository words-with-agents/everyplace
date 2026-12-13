import * as v from "valibot"
import { workspaceViews } from "./workspace-routes.ts"

const views = ["signin", ...workspaceViews] as const
export const browserEvent = v.strictObject({
  view: v.picklist(views),
  action: v.picklist(["view", "vue_error", "script_error", "unhandled_rejection"]),
  errorType: v.optional(v.picklist(["Error", "TypeError", "SyntaxError", "RangeError", "ReferenceError", "NetworkError", "Other"])),
})
export type BrowserEvent = v.InferOutput<typeof browserEvent>
