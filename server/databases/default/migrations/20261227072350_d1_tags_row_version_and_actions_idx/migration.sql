-- One 12-char digest or dirty sentinel ('!' || 16 hex chars) per profile, set eagerly on logo write and overwritten lazily on read.
ALTER TABLE `workspaces` ADD `logo_tag` text;
--> statement-breakpoint
-- Monotonic integer incremented on public field edits for zero-blob ETag checks; one value per webhook or task, overwritten in place.
ALTER TABLE `webhooks` ADD `row_version` integer DEFAULT 1 NOT NULL;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `computer_actions_machine_at_id_idx` ON `computer_actions` (`machine_id`,`at`,`id`);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `webhooks_workspace_tasks_meta_idx` ON `webhooks` (`workspace_id`,`created_at`,`id`,`row_version`,`machine_id`,`enabled`,`next_run_at`) WHERE "webhooks"."schedule" IS NOT NULL;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `webhooks_workspace_hooks_meta_idx` ON `webhooks` (`workspace_id`,`created_at`,`id`,`row_version`,`machine_id`,`enabled`) WHERE "webhooks"."schedule" IS NULL;
--> statement-breakpoint
DROP TRIGGER IF EXISTS `machines_blob_tag_dirty`;
--> statement-breakpoint
CREATE TRIGGER IF NOT EXISTS `machines_blob_tag_dirty`
AFTER UPDATE OF `icon`, `doctor`, `model_report`, `agent_files` ON `machines`
WHEN NEW.`blob_tag` IS OLD.`blob_tag` AND (
  NEW.`icon` IS NOT OLD.`icon`
  OR NEW.`doctor` IS NOT OLD.`doctor`
  OR NEW.`model_report` IS NOT OLD.`model_report`
  OR NEW.`agent_files` IS NOT OLD.`agent_files`
)
BEGIN
  UPDATE `machines` SET `blob_tag` = '!' || hex(randomblob(8)) WHERE `id` = NEW.`id`;
END;
--> statement-breakpoint
DROP TRIGGER IF EXISTS `machines_blob_tag_insert`;
--> statement-breakpoint
-- Newly paired computers start with all 4 static blob inputs NULL, matching the constant empty digest (`3z9hmASpL9tA`).
CREATE TRIGGER IF NOT EXISTS `machines_blob_tag_insert`
AFTER INSERT ON `machines`
WHEN NEW.`blob_tag` IS NULL
  AND NEW.`icon` IS NULL
  AND NEW.`doctor` IS NULL
  AND NEW.`model_report` IS NULL
  AND NEW.`agent_files` IS NULL
BEGIN
  UPDATE `machines` SET `blob_tag` = '3z9hmASpL9tA' WHERE `id` = NEW.`id`;
END;
--> statement-breakpoint
UPDATE `machines` SET `blob_tag` = NULL;
--> statement-breakpoint
DROP TRIGGER IF EXISTS `workspaces_logo_tag_dirty`;
--> statement-breakpoint
CREATE TRIGGER IF NOT EXISTS `workspaces_logo_tag_dirty`
AFTER UPDATE OF `logo` ON `workspaces`
WHEN NEW.`logo_tag` IS OLD.`logo_tag` AND NEW.`logo` IS NOT OLD.`logo`
BEGIN
  UPDATE `workspaces`
  SET `logo_tag` = CASE WHEN NEW.`logo` IS NULL THEN NULL ELSE '!' || hex(randomblob(8)) END
  WHERE `id` = NEW.`id`;
END;
--> statement-breakpoint
DROP TRIGGER IF EXISTS `webhooks_row_version_bump`;
--> statement-breakpoint
CREATE TRIGGER IF NOT EXISTS `webhooks_row_version_bump`
AFTER UPDATE OF `name`, `enabled`, `signature`, `prompt`, `fields`, `provider`, `model`, `options`, `project`, `worktree_base`, `machine_id`, `any_computer`, `filters`, `replay_key`, `max_per_hour`, `max_age_seconds`, `created_at`, `schedule`, `next_run_at` ON `webhooks`
WHEN NEW.`row_version` = OLD.`row_version` AND (
  NEW.`name` IS NOT OLD.`name`
  OR NEW.`enabled` IS NOT OLD.`enabled`
  OR NEW.`signature` IS NOT OLD.`signature`
  OR NEW.`prompt` IS NOT OLD.`prompt`
  OR NEW.`fields` IS NOT OLD.`fields`
  OR NEW.`provider` IS NOT OLD.`provider`
  OR NEW.`model` IS NOT OLD.`model`
  OR NEW.`options` IS NOT OLD.`options`
  OR NEW.`project` IS NOT OLD.`project`
  OR NEW.`worktree_base` IS NOT OLD.`worktree_base`
  OR NEW.`machine_id` IS NOT OLD.`machine_id`
  OR NEW.`any_computer` IS NOT OLD.`any_computer`
  OR NEW.`filters` IS NOT OLD.`filters`
  OR NEW.`replay_key` IS NOT OLD.`replay_key`
  OR NEW.`max_per_hour` IS NOT OLD.`max_per_hour`
  OR NEW.`max_age_seconds` IS NOT OLD.`max_age_seconds`
  OR NEW.`created_at` IS NOT OLD.`created_at`
  OR NEW.`schedule` IS NOT OLD.`schedule`
  OR NEW.`next_run_at` IS NOT OLD.`next_run_at`
)
BEGIN
  UPDATE `webhooks` SET `row_version` = OLD.`row_version` + 1 WHERE `id` = NEW.`id`;
END;
