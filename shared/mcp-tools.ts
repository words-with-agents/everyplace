import type { JsonSchema } from "@valibot/to-json-schema"
import { feedbackInput, reportDescription } from "../cli/src/usage/limitations.mjs"
import { workflowDescriptions } from "../cli/src/usage/workflow-report.mjs"

export const workflowTools = [
  { name: "get_workflows", title: "Read workflows", description: workflowDescriptions.report },
  { name: "get_tool_friction", title: "Rank tool friction", description: workflowDescriptions.friction },
] as const

export const reportTool = {
  name: "report_limitation" as const,
  title: "Report a limitation",
  description: reportDescription as string,
  annotations: {
    title: "Report a limitation",
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: false,
    openWorldHint: false,
  },
  inputSchema: feedbackInput["~standard"].jsonSchema.input({ target: "draft-2020-12" }) as JsonSchema,
}
