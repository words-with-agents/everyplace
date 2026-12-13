CREATE TABLE `public_skills` (
	`item_id` text PRIMARY KEY,
	`name` text NOT NULL UNIQUE,
	`version` integer NOT NULL,
	CONSTRAINT `fk_public_skills_item_id_loadout_items_id_fk` FOREIGN KEY (`item_id`) REFERENCES `loadout_items`(`id`) ON DELETE CASCADE
);
--> statement-breakpoint
CREATE TABLE `skill_grants` (
	`id` text PRIMARY KEY,
	`item_id` text NOT NULL,
	`email` text NOT NULL,
	`role` text NOT NULL,
	CONSTRAINT `fk_skill_grants_item_id_loadout_items_id_fk` FOREIGN KEY (`item_id`) REFERENCES `loadout_items`(`id`) ON DELETE CASCADE
);
--> statement-breakpoint
CREATE TABLE `skill_proposals` (
	`name` text NOT NULL,
	`version` integer NOT NULL,
	`body` text NOT NULL,
	`files` text NOT NULL,
	`created_at` integer NOT NULL,
	`id` text PRIMARY KEY,
	`item_id` text NOT NULL,
	`author` text NOT NULL,
	`grant_id` text,
	CONSTRAINT `fk_skill_proposals_item_id_loadout_items_id_fk` FOREIGN KEY (`item_id`) REFERENCES `loadout_items`(`id`) ON DELETE CASCADE,
	CONSTRAINT `fk_skill_proposals_grant_id_skill_grants_id_fk` FOREIGN KEY (`grant_id`) REFERENCES `skill_grants`(`id`) ON DELETE CASCADE
);
--> statement-breakpoint
CREATE TABLE `skill_releases` (
	`name` text NOT NULL,
	`version` integer NOT NULL,
	`body` text NOT NULL,
	`files` text NOT NULL,
	`created_at` integer NOT NULL,
	`item_id` text NOT NULL,
	`digest` text NOT NULL,
	`publisher` text NOT NULL,
	CONSTRAINT `skill_releases_pk` PRIMARY KEY(`item_id`, `version`),
	CONSTRAINT `fk_skill_releases_item_id_loadout_items_id_fk` FOREIGN KEY (`item_id`) REFERENCES `loadout_items`(`id`) ON DELETE CASCADE
);
--> statement-breakpoint
CREATE TABLE `skill_tokens` (
	`id` text PRIMARY KEY,
	`workspace_id` text NOT NULL,
	`item_id` text,
	`token_hash` text NOT NULL UNIQUE,
	`created_at` integer NOT NULL,
	CONSTRAINT `fk_skill_tokens_workspace_id_loadout_workspaces_id_fk` FOREIGN KEY (`workspace_id`) REFERENCES `loadout_workspaces`(`id`) ON DELETE CASCADE,
	CONSTRAINT `fk_skill_tokens_item_id_loadout_items_id_fk` FOREIGN KEY (`item_id`) REFERENCES `loadout_items`(`id`) ON DELETE CASCADE
);
--> statement-breakpoint
ALTER TABLE `loadout_machines` ADD `skill_files` integer DEFAULT false NOT NULL;
--> statement-breakpoint
ALTER TABLE loadout_items ADD files text;
--> statement-breakpoint
ALTER TABLE loadout_items ADD digest text;
--> statement-breakpoint
ALTER TABLE loadout_items ADD publisher text;
--> statement-breakpoint
ALTER TABLE loadout_items ADD grant_id text REFERENCES skill_grants(id) ON DELETE CASCADE;
--> statement-breakpoint
ALTER TABLE loadout_items ADD following integer DEFAULT false NOT NULL;
--> statement-breakpoint
ALTER TABLE loadout_items ADD opt_in integer DEFAULT false NOT NULL;
--> statement-breakpoint
CREATE UNIQUE INDEX skill_installation ON loadout_items(grant_id);
--> statement-breakpoint
CREATE UNIQUE INDEX skill_recipient ON skill_grants(item_id,email);
--> statement-breakpoint
CREATE TRIGGER skill_first_release AFTER INSERT ON loadout_items
WHEN NEW.digest IS NOT NULL AND NEW.grant_id IS NULL
BEGIN
  INSERT INTO skill_releases(item_id, version, name, body, files, digest, publisher, created_at)
  VALUES (NEW.id, NEW.version, NEW.name, NEW.body, NEW.files, NEW.digest, NEW.publisher, NEW.updated_at);
END;
--> statement-breakpoint
CREATE TRIGGER skill_publish AFTER UPDATE ON loadout_items
WHEN NEW.digest IS NOT NULL AND NEW.grant_id IS NULL AND (OLD.digest IS NULL OR NEW.version != OLD.version)
BEGIN
  INSERT INTO skill_releases(item_id, version, name, body, files, digest, publisher, created_at)
  VALUES (NEW.id, NEW.version, NEW.name, NEW.body, NEW.files, NEW.digest, NEW.publisher, NEW.updated_at);
  UPDATE loadout_items SET version = NEW.version, name = NEW.name, body = NEW.body,
    files = NEW.files, digest = NEW.digest, updated_at = NEW.updated_at
  WHERE following AND grant_id IN (SELECT id FROM skill_grants WHERE item_id = NEW.id);
END;
--> statement-breakpoint
CREATE TRIGGER skill_choose_computers AFTER INSERT ON loadout_items WHEN NEW.opt_in
BEGIN
  INSERT INTO skill_exclusions(machine_id, item_id, agent)
  SELECT id, NEW.id, 'codex' FROM loadout_machines WHERE workspace_id = NEW.workspace_id
  UNION ALL SELECT id, NEW.id, 'claude' FROM loadout_machines WHERE workspace_id = NEW.workspace_id;
END;
--> statement-breakpoint
CREATE TRIGGER skill_choose_new_computer AFTER INSERT ON loadout_machines
BEGIN
  INSERT INTO skill_exclusions(machine_id, item_id, agent)
  SELECT NEW.id, id, 'codex' FROM loadout_items WHERE workspace_id = NEW.workspace_id AND opt_in
  UNION ALL SELECT NEW.id, id, 'claude' FROM loadout_items WHERE workspace_id = NEW.workspace_id AND opt_in;
END;
