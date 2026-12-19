DROP INDEX `computer_sessions_updated_idx`;--> statement-breakpoint
DROP INDEX `computer_sessions_machine_epoch_updated_idx`;--> statement-breakpoint
DROP TABLE `computer_sessions`;--> statement-breakpoint
ALTER TABLE `loadout_machines` DROP COLUMN `activity_epoch`;