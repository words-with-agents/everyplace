export const ACTION_KINDS = ["revive", "park", "discharge", "give_up", "rotate_account", "warm_quota", "webhook_run", "task_run"] as const
export const ACTION_ACTORS = ["recovery", "rotation", "webhook", "schedule"] as const
export const ACTION_SUBJECTS = ["thread", "account", "computer", "webhook"] as const
export const ACTION_CAUSES = ["quota", "provider_outage", "memory", "restart", "transient"] as const
export const ACTION_OUTCOMES = ["pending", "ok", "failed", "skipped"] as const
