CREATE TABLE `invitation` (
	`id` text PRIMARY KEY,
	`organization_id` text NOT NULL,
	`email` text NOT NULL,
	`role` text,
	`status` text DEFAULT 'pending' NOT NULL,
	`expires_at` integer NOT NULL,
	`created_at` integer DEFAULT (cast(unixepoch('subsecond') * 1000 as integer)) NOT NULL,
	`inviter_id` text NOT NULL,
	CONSTRAINT `fk_invitation_organization_id_organization_id_fk` FOREIGN KEY (`organization_id`) REFERENCES `organization`(`id`) ON DELETE CASCADE,
	CONSTRAINT `fk_invitation_inviter_id_user_id_fk` FOREIGN KEY (`inviter_id`) REFERENCES `user`(`id`) ON DELETE CASCADE
);
--> statement-breakpoint
CREATE TABLE `member` (
	`id` text PRIMARY KEY,
	`organization_id` text NOT NULL,
	`user_id` text NOT NULL,
	`role` text DEFAULT 'member' NOT NULL,
	`created_at` integer NOT NULL,
	CONSTRAINT `fk_member_organization_id_organization_id_fk` FOREIGN KEY (`organization_id`) REFERENCES `organization`(`id`) ON DELETE CASCADE,
	CONSTRAINT `fk_member_user_id_user_id_fk` FOREIGN KEY (`user_id`) REFERENCES `user`(`id`) ON DELETE CASCADE
);
--> statement-breakpoint
CREATE TABLE `organization` (
	`id` text PRIMARY KEY,
	`name` text NOT NULL,
	`slug` text NOT NULL,
	`logo` text,
	`created_at` integer NOT NULL,
	`metadata` text
);
--> statement-breakpoint
CREATE TABLE `organization_tokens` (
	`id` text PRIMARY KEY,
	`workspace_id` text NOT NULL,
	`token_hash` text NOT NULL UNIQUE,
	`name` text NOT NULL,
	`item_ids` text,
	`created_at` integer NOT NULL,
	CONSTRAINT `fk_organization_tokens_workspace_id_loadout_workspaces_id_fk` FOREIGN KEY (`workspace_id`) REFERENCES `loadout_workspaces`(`id`) ON DELETE CASCADE
);
--> statement-breakpoint
ALTER TABLE `skill_grants` ADD `member_id` text REFERENCES member(id) ON DELETE CASCADE;
--> statement-breakpoint
CREATE INDEX `invitation_organizationId_idx` ON `invitation` (`organization_id`);
--> statement-breakpoint
CREATE INDEX `invitation_email_idx` ON `invitation` (`email`);
--> statement-breakpoint
CREATE INDEX `member_organizationId_idx` ON `member` (`organization_id`);
--> statement-breakpoint
CREATE INDEX `member_userId_idx` ON `member` (`user_id`);
--> statement-breakpoint
CREATE UNIQUE INDEX `organization_slug_uidx` ON `organization` (`slug`);
--> statement-breakpoint
CREATE UNIQUE INDEX organization_membership ON member(organization_id, user_id);
--> statement-breakpoint
CREATE UNIQUE INDEX pending_invitation ON invitation(organization_id, email) WHERE status = 'pending';
--> statement-breakpoint
CREATE TRIGGER organization_library AFTER INSERT ON organization
BEGIN
  INSERT INTO loadout_workspaces (id, user_id, name, created_at)
  VALUES (NEW.id, NEW.id, NEW.slug, NEW.created_at);
  INSERT INTO member (id, organization_id, user_id, role, created_at)
  VALUES ('mb_' || lower(hex(randomblob(10))), NEW.id, json_extract(NEW.metadata, '$.createdBy'), 'owner', NEW.created_at);
END;
--> statement-breakpoint
CREATE TRIGGER organization_cleanup AFTER DELETE ON organization
BEGIN
  DELETE FROM loadout_workspaces WHERE id = OLD.id;
END;
--> statement-breakpoint
CREATE TRIGGER member_removed AFTER DELETE ON member
BEGIN
  DELETE FROM invitation WHERE organization_id = OLD.organization_id AND inviter_id = OLD.user_id AND status = 'pending';
END;
--> statement-breakpoint
CREATE TRIGGER member_role_changed AFTER UPDATE OF role ON member WHEN OLD.role <> NEW.role AND NEW.role <> 'owner'
BEGIN
  DELETE FROM invitation WHERE organization_id = NEW.organization_id AND inviter_id = NEW.user_id AND status = 'pending'
    AND (NEW.role = 'member' OR role <> 'member');
END;
--> statement-breakpoint
CREATE TRIGGER invitation_accepted AFTER INSERT ON member
BEGIN
  UPDATE invitation SET status = 'accepted'
  WHERE organization_id = NEW.organization_id AND status = 'pending'
    AND email = (SELECT lower(email) FROM user WHERE id = NEW.user_id);
END;
