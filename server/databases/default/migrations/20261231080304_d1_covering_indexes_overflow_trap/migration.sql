DROP INDEX IF EXISTS `items_workspace_targets_idx`;
--> statement-breakpoint
DROP INDEX IF EXISTS `webhook_deliveries_webhook_pending_idx`;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `limitation_days_machine_day_updated_idx` ON `limitation_days` (`machine_id`,`day`,`updated_at`);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `usage_days_machine_day_updated_idx` ON `usage_days` (`machine_id`,`day`,`updated_at`);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `workspaces_user_list_idx` ON `workspaces` (`user_id`,`created_at`,`name`,`id`,`import_profile`,`agent_access`,`agent_usage_access`,`revision`,`primary_machine_id`,`logo_tag`);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `skill_releases_meta_idx` ON `skill_releases` (`item_id`,`version`,`created_at`,`digest`,`publisher`);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `webhooks_workspace_dispatch_idx` ON `webhooks` (`workspace_id`,`enabled`,`machine_id`,`any_computer`,`next_run_at`,`id`,`provider`,`schedule`,`row_version`,`project`,`worktree_base`,`options`) WHERE "webhooks"."enabled" = 1;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `items_workspace_targets_idx` ON `items` (`workspace_id`,`kind`,`name`,`id`,`opt_in`,`target_defaults`,`version`,`updated_at`,`following`,`grant_id`,`digest`);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `webhook_deliveries_webhook_pending_idx` ON `webhook_deliveries` (`webhook_id`,`state`,`at`,`claimed_at`) WHERE "webhook_deliveries"."state" IN ('queued', 'claimed');
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `invitation_inviter_id_idx` ON `invitation` (`inviter_id`);
