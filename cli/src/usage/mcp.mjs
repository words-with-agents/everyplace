import { serveTools } from "../mcp-stdio.mjs"

// The tools are the operations the grants allow; a local client can neither select a filesystem path nor choose the upload destination.
export const serveUsage = (input, output, { operations, instructions }) =>
  serveTools(input, output, "everyplace-usage", [], undefined, { operations, instructions })
