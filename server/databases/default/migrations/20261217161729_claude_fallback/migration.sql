ALTER TABLE `loadout_machines` ADD `claude_fallback` text;--> statement-breakpoint
ALTER TABLE `loadout_machines` ADD `claude_fallback_revision` integer DEFAULT 0 NOT NULL;