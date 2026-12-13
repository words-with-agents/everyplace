ALTER TABLE `loadout_workspaces` ADD `logo` text;--> statement-breakpoint
ALTER TABLE `loadout_workspaces` ADD `import_profile` text DEFAULT '' NOT NULL;--> statement-breakpoint
UPDATE `loadout_workspaces` SET `import_profile` = `name`;--> statement-breakpoint
CREATE UNIQUE INDEX `loadout_workspaces_user_profile_idx` ON `loadout_workspaces` (`user_id`,`import_profile`);
