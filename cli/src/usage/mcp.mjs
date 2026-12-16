import { actionsTool, localActions } from "../actions-local.mjs"
import { serveTools } from "../mcp-stdio.mjs"
import { toolFailure } from "./failure.mjs"

// The tools are the operations the grants allow; a local client can neither select a filesystem path nor choose the upload destination.
// `actions` is the data directory when the person passed --actions, which adds the local action log beside them.
export const serveUsage = (input, output, { operations, instructions }, actions) =>
  serveTools(input, output, "everyplace-usage", actions ? [actionsTool] : [], (tool, args) => {
    try {
      return { result: { content: [{ type: "text", text: JSON.stringify(localActions(actions, args)) }] } }
    } catch (error) {
      return { result: { isError: true, content: [{ type: "text", text: toolFailure(tool.name, error) }] } }
    }
  }, { operations, instructions })
