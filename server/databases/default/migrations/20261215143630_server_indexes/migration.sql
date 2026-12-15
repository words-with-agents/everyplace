CREATE INDEX `computer_sessions_machine_epoch_updated_idx` ON `computer_sessions` (`machine_id`,`epoch`,`updated_at`);--> statement-breakpoint
CREATE INDEX `direct_limitations_contributed_at_idx` ON `direct_limitations` (`at`) WHERE "direct_limitations"."contributed" = 1;--> statement-breakpoint
CREATE INDEX `loadout_workspaces_primary_machine_idx` ON `loadout_workspaces` (`primary_machine_id`);--> statement-breakpoint
CREATE INDEX `organization_tokens_workspace_idx` ON `organization_tokens` (`workspace_id`);--> statement-breakpoint
CREATE INDEX `skill_exclusions_item_idx` ON `skill_exclusions` (`item_id`);--> statement-breakpoint
CREATE INDEX `skill_grants_email_member_idx` ON `skill_grants` (`email`,`member_id`);--> statement-breakpoint
CREATE INDEX `skill_grants_member_idx` ON `skill_grants` (`member_id`);--> statement-breakpoint
CREATE INDEX `skill_proposals_item_idx` ON `skill_proposals` (`item_id`);--> statement-breakpoint
CREATE INDEX `skill_proposals_grant_idx` ON `skill_proposals` (`grant_id`);--> statement-breakpoint
CREATE INDEX `skill_tokens_workspace_idx` ON `skill_tokens` (`workspace_id`);--> statement-breakpoint
CREATE INDEX `skill_tokens_item_idx` ON `skill_tokens` (`item_id`);--> statement-breakpoint
CREATE INDEX `teleproxy_actions_machine_idx` ON `teleproxy_actions` (`machine_id`);