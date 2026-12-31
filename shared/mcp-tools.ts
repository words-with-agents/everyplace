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

export const publishTools = [
  "set_workspace_logo", "set_computer_icon", "set_computer_use", "run_doctor", "get_skill_proposal_base", "propose_skill",
  "create_skill", "update_instruction", "get_agent_settings", "set_history_retention", "set_agent_setting", "update_skill",
] as const

/** Built-in tools the hosted connector lists, in the order it lists them. */
export const hostedTools = [
  "list_workspaces", "search_skills", "get_skill", "list_connections", "list_computers", "get_doctor", "list_history", "get_usage", "get_actions",
  ...workflowTools.map(item => item.name), "get_my_limitations", "get_limitations", reportTool.name, ...publishTools,
] as const

/** The connector adds these separately when connected services are enabled. */
export const serviceToolNames = {
  search: "search_services",
  read: "read_service",
  write: "write_service",
  approval: "check_approval",
} as const
