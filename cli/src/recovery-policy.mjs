import { poolResumeMessage } from "@everyplace/ai-recovery"

export { classify, DEAD, failedToStart, leaveAlone, memoryReady, planRecovery, poolCapacity, probeWait, REVIEW_ATTEMPTS } from "@everyplace/ai-recovery"
export { openQuotaClaims } from "@everyplace/ai-recovery/claims"

const WHY = {
  quota: "a usage limit",
  provider_outage: "the model provider was unavailable",
  memory: "the agent process was killed, probably for lack of memory",
  restart: "T3 restarted",
  transient: "the provider connection dropped",
}

export const recoveryMessage = (cause, n) => `[Everyplace recovery ${n}/3] Your last run stopped because ${WHY[cause]}. Continue the same task from the saved context: before repeating anything, check what already ran (git, pull requests, files and background jobs), because a build or test you started may still be running. Do not redo completed work.`

const recoveryPrompts = new Set([poolResumeMessage])
for (const cause of Object.keys(WHY)) {
  for (let attempt = 1; attempt <= 3; attempt++) recoveryPrompts.add(recoveryMessage(cause, attempt))
}

export const isRecoveryPrompt = text => recoveryPrompts.has(text)
