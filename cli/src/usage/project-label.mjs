import { basename, isAbsolute } from "node:path"
import { label } from "./label.mjs"
import { containsSecret, SENSITIVE_FILE } from "../redaction.mjs"

export function projectLabel(cwd) {
  if (typeof cwd !== "string" || !isAbsolute(cwd)) return
  const name = label(basename(cwd))
  if (name !== "other" && !SENSITIVE_FILE.test(name) && !containsSecret(name)) return name
}
