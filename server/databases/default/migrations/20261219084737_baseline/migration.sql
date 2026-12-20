CREATE TABLE `device_code` (
	`id` text PRIMARY KEY,
	`device_code` text NOT NULL UNIQUE,
	`user_code` text NOT NULL UNIQUE,
	`user_id` text,
	`expires_at` integer NOT NULL,
	`status` text NOT NULL,
	`last_polled_at` integer,
	`polling_interval` integer,
	`client_id` text,
	`scope` text,
	CONSTRAINT `fk_device_code_user_id_user_id_fk` FOREIGN KEY (`user_id`) REFERENCES `user`(`id`) ON DELETE CASCADE
);
--> statement-breakpoint
CREATE TABLE `apikey` (
	`id` text PRIMARY KEY,
	`config_id` text DEFAULT 'default' NOT NULL,
	`name` text,
	`start` text,
	`reference_id` text NOT NULL,
	`prefix` text,
	`key` text NOT NULL,
	`refill_interval` integer,
	`refill_amount` integer,
	`last_refill_at` integer,
	`enabled` integer DEFAULT true,
	`rate_limit_enabled` integer DEFAULT true,
	`rate_limit_time_window` integer DEFAULT 86400000,
	`rate_limit_max` integer DEFAULT 10,
	`request_count` integer DEFAULT 0,
	`remaining` integer,
	`last_request` integer,
	`expires_at` integer,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	`permissions` text,
	`metadata` text
);
--> statement-breakpoint
CREATE INDEX `apikey_configId_idx` ON `apikey` (`config_id`);--> statement-breakpoint
CREATE INDEX `apikey_referenceId_idx` ON `apikey` (`reference_id`);--> statement-breakpoint
CREATE INDEX `apikey_key_idx` ON `apikey` (`key`);--> statement-breakpoint
CREATE TABLE `account` (
	`id` text PRIMARY KEY,
	`account_id` text NOT NULL,
	`provider_id` text NOT NULL,
	`user_id` text NOT NULL,
	`access_token` text,
	`refresh_token` text,
	`id_token` text,
	`access_token_expires_at` integer,
	`refresh_token_expires_at` integer,
	`scope` text,
	`password` text,
	`created_at` integer DEFAULT (cast(unixepoch('subsecond') * 1000 as integer)) NOT NULL,
	`updated_at` integer NOT NULL,
	CONSTRAINT `fk_account_user_id_user_id_fk` FOREIGN KEY (`user_id`) REFERENCES `user`(`id`) ON DELETE CASCADE
);
--> statement-breakpoint
CREATE TABLE `computer_actions` (
	`machine_id` text NOT NULL,
	`id` text NOT NULL,
	`at` integer NOT NULL,
	`kind` text NOT NULL,
	`actor` text NOT NULL,
	`subject_kind` text NOT NULL,
	`subject` text NOT NULL,
	`cause` text,
	`outcome` text NOT NULL,
	`parent_id` text,
	`project` text,
	CONSTRAINT `computer_actions_pk` PRIMARY KEY(`machine_id`, `id`),
	CONSTRAINT `fk_computer_actions_machine_id_everyplace_machines_id_fk` FOREIGN KEY (`machine_id`) REFERENCES `everyplace_machines`(`id`) ON DELETE CASCADE
);
--> statement-breakpoint
CREATE TABLE `computer_jobs` (
	`machine_id` text PRIMARY KEY,
	`epoch` integer DEFAULT 0 NOT NULL,
	`reported_at` integer,
	`report` text,
	CONSTRAINT `fk_computer_jobs_machine_id_everyplace_machines_id_fk` FOREIGN KEY (`machine_id`) REFERENCES `everyplace_machines`(`id`) ON DELETE CASCADE
);
--> statement-breakpoint
CREATE TABLE `computer_sessions` (
	`machine_id` text NOT NULL,
	`id` text NOT NULL,
	`updated_at` integer NOT NULL,
	`epoch` integer NOT NULL,
	`details` text NOT NULL,
	`answer` text,
	CONSTRAINT `computer_sessions_pk` PRIMARY KEY(`machine_id`, `id`),
	CONSTRAINT `fk_computer_sessions_machine_id_everyplace_machines_id_fk` FOREIGN KEY (`machine_id`) REFERENCES `everyplace_machines`(`id`) ON DELETE CASCADE
);
--> statement-breakpoint
CREATE TABLE `connection_inventory` (
	`workspace_id` text PRIMARY KEY,
	`version` integer NOT NULL,
	`apps` text NOT NULL,
	CONSTRAINT `fk_connection_inventory_workspace_id_everyplace_workspaces_id_fk` FOREIGN KEY (`workspace_id`) REFERENCES `everyplace_workspaces`(`id`) ON DELETE CASCADE
);
--> statement-breakpoint
CREATE TABLE `console_links` (
	`id` text PRIMARY KEY,
	`user_id` text NOT NULL UNIQUE,
	`user_email` text NOT NULL,
	`console_email` text NOT NULL,
	`console_id` text UNIQUE,
	`expires_at` integer NOT NULL,
	CONSTRAINT `fk_console_links_user_id_user_id_fk` FOREIGN KEY (`user_id`) REFERENCES `user`(`id`) ON DELETE CASCADE
);
--> statement-breakpoint
CREATE TABLE `direct_limitations` (
	`id` integer PRIMARY KEY,
	`workspace_id` text NOT NULL,
	`at` integer NOT NULL,
	`report` text NOT NULL,
	`contributed` integer DEFAULT false NOT NULL,
	CONSTRAINT `fk_direct_limitations_workspace_id_everyplace_workspaces_id_fk` FOREIGN KEY (`workspace_id`) REFERENCES `everyplace_workspaces`(`id`) ON DELETE CASCADE
);
--> statement-breakpoint
CREATE TABLE `everyplace_items` (
	`id` text PRIMARY KEY,
	`workspace_id` text NOT NULL,
	`kind` text NOT NULL,
	`name` text NOT NULL,
	`body` text NOT NULL,
	`files` text,
	`digest` text,
	`publisher` text,
	`authorship` text,
	`grant_id` text UNIQUE,
	`following` integer DEFAULT false NOT NULL,
	`target_defaults` text,
	`opt_in` integer DEFAULT false NOT NULL,
	`read_preference` text,
	`source` text DEFAULT '' NOT NULL,
	`version` integer DEFAULT 1 NOT NULL,
	`updated_at` integer NOT NULL,
	CONSTRAINT `fk_everyplace_items_workspace_id_everyplace_workspaces_id_fk` FOREIGN KEY (`workspace_id`) REFERENCES `everyplace_workspaces`(`id`) ON DELETE CASCADE,
	CONSTRAINT `fk_everyplace_items_grant_id_skill_grants_id_fk` FOREIGN KEY (`grant_id`) REFERENCES `skill_grants`(`id`) ON DELETE CASCADE
);
--> statement-breakpoint
CREATE TABLE `limitation_days` (
	`machine_id` text NOT NULL,
	`day` text NOT NULL,
	`updated_at` integer NOT NULL,
	`rows` text NOT NULL,
	CONSTRAINT `limitation_days_pk` PRIMARY KEY(`machine_id`, `day`),
	CONSTRAINT `fk_limitation_days_machine_id_everyplace_machines_id_fk` FOREIGN KEY (`machine_id`) REFERENCES `everyplace_machines`(`id`) ON DELETE CASCADE
);
--> statement-breakpoint
CREATE TABLE `everyplace_machines` (
	`id` text PRIMARY KEY,
	`workspace_id` text NOT NULL,
	`name` text NOT NULL,
	`icon` text,
	`activity_epoch` integer DEFAULT 0 NOT NULL,
	`actions_epoch` integer DEFAULT 0 NOT NULL,
	`token_hash` text NOT NULL UNIQUE,
	`last_seen` integer NOT NULL,
	`revision` integer DEFAULT -1 NOT NULL,
	`skills_only` integer DEFAULT false NOT NULL,
	`skill_files` integer DEFAULT false NOT NULL,
	`skill_targets` integer DEFAULT false NOT NULL,
	`connection_targets` integer DEFAULT false NOT NULL,
	`conflict` integer DEFAULT false NOT NULL,
	`disk_free` integer,
	`memory_free` integer,
	`doctor` text,
	`claude_fallback` text,
	`claude_fallback_revision` integer DEFAULT 0 NOT NULL,
	`claude_fallback_device_edits` integer DEFAULT false NOT NULL,
	`account_selection` text,
	`proxy_endpoint` text,
	`discovery_id` text,
	`tailscale` text,
	`jobs` text DEFAULT '[]' NOT NULL,
	`model_report` text,
	`agent_files` text,
	`setup` text,
	`created_at` integer NOT NULL,
	CONSTRAINT `fk_everyplace_machines_workspace_id_everyplace_workspaces_id_fk` FOREIGN KEY (`workspace_id`) REFERENCES `everyplace_workspaces`(`id`) ON DELETE CASCADE
);
--> statement-breakpoint
CREATE TABLE `everyplace_pairings` (
	`skills_only` integer DEFAULT false NOT NULL,
	`code_hash` text PRIMARY KEY,
	`workspace_id` text NOT NULL,
	`expires_at` integer NOT NULL,
	`used_at` integer,
	CONSTRAINT `fk_everyplace_pairings_workspace_id_everyplace_workspaces_id_fk` FOREIGN KEY (`workspace_id`) REFERENCES `everyplace_workspaces`(`id`) ON DELETE CASCADE
);
--> statement-breakpoint
CREATE TABLE `everyplace_usage` (
	`machine_id` text NOT NULL,
	`day` text NOT NULL,
	`updated_at` integer NOT NULL,
	`rows` text NOT NULL,
	CONSTRAINT `everyplace_usage_pk` PRIMARY KEY(`machine_id`, `day`),
	CONSTRAINT `fk_everyplace_usage_machine_id_everyplace_machines_id_fk` FOREIGN KEY (`machine_id`) REFERENCES `everyplace_machines`(`id`) ON DELETE CASCADE
);
--> statement-breakpoint
CREATE TABLE `workflow_days` (
	`machine_id` text NOT NULL,
	`day` text NOT NULL,
	`updated_at` integer NOT NULL,
	`rows` text NOT NULL,
	CONSTRAINT `workflow_days_pk` PRIMARY KEY(`machine_id`, `day`),
	CONSTRAINT `fk_workflow_days_machine_id_everyplace_machines_id_fk` FOREIGN KEY (`machine_id`) REFERENCES `everyplace_machines`(`id`) ON DELETE CASCADE
);
--> statement-breakpoint
CREATE TABLE `everyplace_workspaces` (
	`id` text PRIMARY KEY,
	`user_id` text NOT NULL,
	`model_rules` text,
	`primary_machine_id` text,
	`name` text NOT NULL,
	`logo` text,
	`import_profile` text DEFAULT '' NOT NULL,
	`revision` integer DEFAULT 0 NOT NULL,
	`agent_access` text DEFAULT 'off' NOT NULL,
	`agent_usage_access` integer DEFAULT false NOT NULL,
	`created_at` integer NOT NULL,
	CONSTRAINT `fk_everyplace_workspaces_primary_machine_id_everyplace_machines_id_fk` FOREIGN KEY (`primary_machine_id`) REFERENCES `everyplace_machines`(`id`) ON DELETE SET NULL
);
--> statement-breakpoint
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
CREATE TABLE `jwks` (
	`id` text PRIMARY KEY,
	`public_key` text NOT NULL,
	`private_key` text NOT NULL,
	`created_at` integer NOT NULL,
	`expires_at` integer,
	`alg` text,
	`crv` text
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
CREATE TABLE `oauth_access_token` (
	`id` text PRIMARY KEY,
	`token` text UNIQUE,
	`client_id` text NOT NULL,
	`session_id` text,
	`user_id` text,
	`reference_id` text,
	`authorization_code_id` text,
	`resources` text,
	`requested_user_info_claims` text,
	`refresh_id` text,
	`expires_at` integer,
	`created_at` integer,
	`revoked` integer,
	`confirmation` text,
	`scopes` text NOT NULL,
	CONSTRAINT `fk_oauth_access_token_client_id_oauth_client_client_id_fk` FOREIGN KEY (`client_id`) REFERENCES `oauth_client`(`client_id`) ON DELETE CASCADE,
	CONSTRAINT `fk_oauth_access_token_session_id_session_id_fk` FOREIGN KEY (`session_id`) REFERENCES `session`(`id`) ON DELETE SET NULL,
	CONSTRAINT `fk_oauth_access_token_user_id_user_id_fk` FOREIGN KEY (`user_id`) REFERENCES `user`(`id`) ON DELETE CASCADE,
	CONSTRAINT `fk_oauth_access_token_refresh_id_oauth_refresh_token_id_fk` FOREIGN KEY (`refresh_id`) REFERENCES `oauth_refresh_token`(`id`) ON DELETE CASCADE
);
--> statement-breakpoint
CREATE TABLE `oauth_client` (
	`id` text PRIMARY KEY,
	`client_id` text NOT NULL UNIQUE,
	`client_secret` text,
	`client_discovery_id` text,
	`disabled` integer DEFAULT false,
	`skip_consent` integer,
	`enable_end_session` integer,
	`subject_type` text,
	`scopes` text,
	`client_credentials_scopes` text DEFAULT '[]',
	`user_id` text,
	`created_at` integer,
	`updated_at` integer,
	`name` text,
	`uri` text,
	`icon` text,
	`contacts` text,
	`tos` text,
	`policy` text,
	`software_id` text,
	`software_version` text,
	`software_statement` text,
	`redirect_uris` text NOT NULL,
	`post_logout_redirect_uris` text,
	`backchannel_logout_uri` text,
	`backchannel_logout_session_required` integer,
	`token_endpoint_auth_method` text,
	`application_type` text,
	`jwks` text,
	`jwks_uri` text,
	`grant_types` text,
	`response_types` text,
	`require_pkce` integer,
	`dpop_bound_access_tokens` integer DEFAULT false,
	`reference_id` text,
	`metadata` text,
	CONSTRAINT `fk_oauth_client_user_id_user_id_fk` FOREIGN KEY (`user_id`) REFERENCES `user`(`id`) ON DELETE CASCADE
);
--> statement-breakpoint
CREATE TABLE `oauth_client_assertion` (
	`id` text PRIMARY KEY,
	`expires_at` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE `oauth_client_resource` (
	`id` text PRIMARY KEY,
	`client_id` text NOT NULL,
	`resource_id` text NOT NULL,
	`metadata` text,
	`created_at` integer,
	CONSTRAINT `fk_oauth_client_resource_client_id_oauth_client_client_id_fk` FOREIGN KEY (`client_id`) REFERENCES `oauth_client`(`client_id`) ON DELETE CASCADE,
	CONSTRAINT `fk_oauth_client_resource_resource_id_oauth_resource_identifier_fk` FOREIGN KEY (`resource_id`) REFERENCES `oauth_resource`(`identifier`) ON DELETE CASCADE
);
--> statement-breakpoint
CREATE TABLE `oauth_consent` (
	`id` text PRIMARY KEY,
	`client_id` text NOT NULL,
	`user_id` text,
	`reference_id` text,
	`resources` text,
	`requested_user_info_claims` text,
	`scopes` text NOT NULL,
	`created_at` integer,
	`updated_at` integer,
	CONSTRAINT `fk_oauth_consent_client_id_oauth_client_client_id_fk` FOREIGN KEY (`client_id`) REFERENCES `oauth_client`(`client_id`) ON DELETE CASCADE,
	CONSTRAINT `fk_oauth_consent_user_id_user_id_fk` FOREIGN KEY (`user_id`) REFERENCES `user`(`id`) ON DELETE CASCADE
);
--> statement-breakpoint
CREATE TABLE `oauth_refresh_token` (
	`id` text PRIMARY KEY,
	`token` text NOT NULL UNIQUE,
	`client_id` text NOT NULL,
	`session_id` text,
	`user_id` text NOT NULL,
	`reference_id` text,
	`authorization_code_id` text,
	`resources` text,
	`requested_user_info_claims` text,
	`expires_at` integer,
	`created_at` integer,
	`revoked` integer,
	`rotated_at` integer,
	`rotation_replay_response` text,
	`rotation_replay_expires_at` integer,
	`auth_time` integer,
	`confirmation` text,
	`scopes` text NOT NULL,
	CONSTRAINT `fk_oauth_refresh_token_client_id_oauth_client_client_id_fk` FOREIGN KEY (`client_id`) REFERENCES `oauth_client`(`client_id`) ON DELETE CASCADE,
	CONSTRAINT `fk_oauth_refresh_token_session_id_session_id_fk` FOREIGN KEY (`session_id`) REFERENCES `session`(`id`) ON DELETE SET NULL,
	CONSTRAINT `fk_oauth_refresh_token_user_id_user_id_fk` FOREIGN KEY (`user_id`) REFERENCES `user`(`id`) ON DELETE CASCADE
);
--> statement-breakpoint
CREATE TABLE `oauth_resource` (
	`id` text PRIMARY KEY,
	`identifier` text NOT NULL UNIQUE,
	`name` text NOT NULL,
	`access_token_ttl` integer,
	`refresh_token_ttl` integer,
	`signing_algorithm` text,
	`signing_key_id` text,
	`allowed_scopes` text,
	`custom_claims` text,
	`dpop_bound_access_tokens_required` integer DEFAULT false,
	`disabled` integer DEFAULT false,
	`created_at` integer,
	`updated_at` integer,
	`policy_version` integer DEFAULT 1,
	`metadata` text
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
	CONSTRAINT `fk_organization_tokens_workspace_id_everyplace_workspaces_id_fk` FOREIGN KEY (`workspace_id`) REFERENCES `everyplace_workspaces`(`id`) ON DELETE CASCADE
);
--> statement-breakpoint
CREATE TABLE `passkey` (
	`id` text PRIMARY KEY,
	`name` text,
	`public_key` text NOT NULL,
	`user_id` text NOT NULL,
	`credential_id` text NOT NULL,
	`counter` integer NOT NULL,
	`device_type` text NOT NULL,
	`backed_up` integer NOT NULL,
	`transports` text,
	`created_at` integer,
	`aaguid` text,
	CONSTRAINT `fk_passkey_user_id_user_id_fk` FOREIGN KEY (`user_id`) REFERENCES `user`(`id`) ON DELETE CASCADE
);
--> statement-breakpoint
CREATE TABLE `public_skills` (
	`item_id` text PRIMARY KEY,
	`name` text NOT NULL UNIQUE,
	`discovery` text,
	`archive` blob,
	`version` integer NOT NULL,
	CONSTRAINT `fk_public_skills_item_id_everyplace_items_id_fk` FOREIGN KEY (`item_id`) REFERENCES `everyplace_items`(`id`) ON DELETE CASCADE
);
--> statement-breakpoint
CREATE TABLE `session` (
	`id` text PRIMARY KEY,
	`expires_at` integer NOT NULL,
	`token` text NOT NULL UNIQUE,
	`created_at` integer DEFAULT (cast(unixepoch('subsecond') * 1000 as integer)) NOT NULL,
	`updated_at` integer NOT NULL,
	`ip_address` text,
	`user_agent` text,
	`user_id` text NOT NULL,
	CONSTRAINT `fk_session_user_id_user_id_fk` FOREIGN KEY (`user_id`) REFERENCES `user`(`id`) ON DELETE CASCADE
);
--> statement-breakpoint
CREATE TABLE `skill_activity` (
	`id` integer PRIMARY KEY,
	`item_id` text NOT NULL,
	`version` integer NOT NULL,
	`event` text NOT NULL,
	CONSTRAINT `fk_skill_activity_item_id_everyplace_items_id_fk` FOREIGN KEY (`item_id`) REFERENCES `everyplace_items`(`id`) ON DELETE CASCADE
);
--> statement-breakpoint
CREATE TABLE `skill_exclusions` (
	`machine_id` text NOT NULL,
	`item_id` text NOT NULL,
	`agent` text NOT NULL,
	`enabled` integer DEFAULT false NOT NULL,
	`automatic` integer DEFAULT false NOT NULL,
	CONSTRAINT `skill_exclusions_pk` PRIMARY KEY(`machine_id`, `item_id`, `agent`),
	CONSTRAINT `fk_skill_exclusions_machine_id_everyplace_machines_id_fk` FOREIGN KEY (`machine_id`) REFERENCES `everyplace_machines`(`id`) ON DELETE CASCADE,
	CONSTRAINT `fk_skill_exclusions_item_id_everyplace_items_id_fk` FOREIGN KEY (`item_id`) REFERENCES `everyplace_items`(`id`) ON DELETE CASCADE
);
--> statement-breakpoint
CREATE TABLE `skill_grants` (
	`member_id` text,
	`id` text PRIMARY KEY,
	`item_id` text NOT NULL,
	`email` text NOT NULL,
	`role` text NOT NULL,
	CONSTRAINT `fk_skill_grants_member_id_member_id_fk` FOREIGN KEY (`member_id`) REFERENCES `member`(`id`) ON DELETE CASCADE,
	CONSTRAINT `fk_skill_grants_item_id_everyplace_items_id_fk` FOREIGN KEY (`item_id`) REFERENCES `everyplace_items`(`id`) ON DELETE CASCADE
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
	`authorship` text,
	`grant_id` text,
	CONSTRAINT `fk_skill_proposals_item_id_everyplace_items_id_fk` FOREIGN KEY (`item_id`) REFERENCES `everyplace_items`(`id`) ON DELETE CASCADE,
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
	CONSTRAINT `fk_skill_releases_item_id_everyplace_items_id_fk` FOREIGN KEY (`item_id`) REFERENCES `everyplace_items`(`id`) ON DELETE CASCADE
);
--> statement-breakpoint
CREATE TABLE `skill_tokens` (
	`id` text PRIMARY KEY,
	`workspace_id` text NOT NULL,
	`item_id` text,
	`token_hash` text NOT NULL UNIQUE,
	`created_at` integer NOT NULL,
	CONSTRAINT `fk_skill_tokens_workspace_id_everyplace_workspaces_id_fk` FOREIGN KEY (`workspace_id`) REFERENCES `everyplace_workspaces`(`id`) ON DELETE CASCADE,
	CONSTRAINT `fk_skill_tokens_item_id_everyplace_items_id_fk` FOREIGN KEY (`item_id`) REFERENCES `everyplace_items`(`id`) ON DELETE CASCADE
);
--> statement-breakpoint
CREATE TABLE `teleproxy_actions` (
	`workspace_id` text NOT NULL,
	`machine_id` text NOT NULL,
	`repository_id` text NOT NULL,
	`repository` text NOT NULL,
	`owner_id` text NOT NULL,
	`workflow` text NOT NULL,
	`branch` text NOT NULL,
	`last_run_id` text,
	`last_used_at` integer,
	CONSTRAINT `teleproxy_actions_pk` PRIMARY KEY(`workspace_id`, `repository_id`),
	CONSTRAINT `fk_teleproxy_actions_workspace_id_everyplace_workspaces_id_fk` FOREIGN KEY (`workspace_id`) REFERENCES `everyplace_workspaces`(`id`) ON DELETE CASCADE,
	CONSTRAINT `fk_teleproxy_actions_machine_id_everyplace_machines_id_fk` FOREIGN KEY (`machine_id`) REFERENCES `everyplace_machines`(`id`) ON DELETE CASCADE
);
--> statement-breakpoint
CREATE TABLE `teleproxy_readers` (
	`workspace_id` text PRIMARY KEY,
	`token_hash` text NOT NULL UNIQUE,
	CONSTRAINT `fk_teleproxy_readers_workspace_id_everyplace_workspaces_id_fk` FOREIGN KEY (`workspace_id`) REFERENCES `everyplace_workspaces`(`id`) ON DELETE CASCADE
);
--> statement-breakpoint
CREATE TABLE `teleproxy_reports` (
	`machine_id` text PRIMARY KEY,
	`snapshot` text NOT NULL,
	`updated_at` integer NOT NULL,
	`accounts` text NOT NULL,
	`reset` text,
	CONSTRAINT `fk_teleproxy_reports_machine_id_everyplace_machines_id_fk` FOREIGN KEY (`machine_id`) REFERENCES `everyplace_machines`(`id`) ON DELETE CASCADE
);
--> statement-breakpoint
CREATE TABLE `user` (
	`id` text PRIMARY KEY,
	`name` text NOT NULL,
	`email` text NOT NULL UNIQUE,
	`email_verified` integer DEFAULT false NOT NULL,
	`image` text,
	`created_at` integer DEFAULT (cast(unixepoch('subsecond') * 1000 as integer)) NOT NULL,
	`updated_at` integer DEFAULT (cast(unixepoch('subsecond') * 1000 as integer)) NOT NULL
);
--> statement-breakpoint
CREATE TABLE `verification` (
	`id` text PRIMARY KEY,
	`identifier` text NOT NULL,
	`value` text NOT NULL,
	`expires_at` integer NOT NULL,
	`created_at` integer DEFAULT (cast(unixepoch('subsecond') * 1000 as integer)) NOT NULL,
	`updated_at` integer DEFAULT (cast(unixepoch('subsecond') * 1000 as integer)) NOT NULL
);
--> statement-breakpoint
CREATE TABLE `vitehub_comment_counters` (
	`scope` text PRIMARY KEY,
	`next` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE `vitehub_comment_forge` (
	`id` text PRIMARY KEY,
	`thread_id` text,
	`repository` text NOT NULL,
	`pull_request` integer NOT NULL,
	`remote_id` text,
	`node_id` text,
	`url` text,
	`digest` text,
	`posted_as` text,
	`minimized` integer DEFAULT false NOT NULL,
	`error` text,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE `vitehub_comment_messages` (
	`id` text PRIMARY KEY,
	`thread_id` text NOT NULL,
	`body` text NOT NULL,
	`author_id` text NOT NULL,
	`author_name` text,
	`author_image` text,
	`actor` text,
	`mentions` text NOT NULL,
	`attachments` text NOT NULL,
	`created_at` integer NOT NULL,
	`edited_at` integer
);
--> statement-breakpoint
CREATE TABLE `vitehub_comment_threads` (
	`id` text PRIMARY KEY,
	`scope` text NOT NULL,
	`n` integer NOT NULL,
	`subject_kind` text NOT NULL,
	`subject_id` text NOT NULL,
	`anchor` text NOT NULL,
	`status` text NOT NULL,
	`resolved_by` text,
	`resolved_at` integer,
	`author_id` text NOT NULL,
	`author_name` text,
	`author_image` text,
	`actor` text,
	`metadata` text,
	`context` text,
	`revision` integer,
	`request_id` text,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE `webhook_deliveries` (
	`id` text PRIMARY KEY,
	`webhook_id` text NOT NULL,
	`at` integer NOT NULL,
	`outcome` text NOT NULL,
	`replay_key` text,
	`payload` text,
	`state` text,
	`machine_id` text,
	`claimed_at` integer,
	`finished_at` integer,
	`runner` text,
	`session_id` text,
	`detail` text,
	CONSTRAINT `fk_webhook_deliveries_webhook_id_webhooks_id_fk` FOREIGN KEY (`webhook_id`) REFERENCES `webhooks`(`id`) ON DELETE CASCADE,
	CONSTRAINT `fk_webhook_deliveries_machine_id_everyplace_machines_id_fk` FOREIGN KEY (`machine_id`) REFERENCES `everyplace_machines`(`id`) ON DELETE SET NULL
);
--> statement-breakpoint
CREATE TABLE `webhooks` (
	`id` text PRIMARY KEY,
	`workspace_id` text NOT NULL,
	`name` text NOT NULL,
	`token_hash` text NOT NULL UNIQUE,
	`enabled` integer DEFAULT true NOT NULL,
	`signature` text,
	`prompt` text NOT NULL,
	`fields` text,
	`provider` text NOT NULL,
	`model` text NOT NULL,
	`options` text NOT NULL,
	`project` text NOT NULL,
	`worktree_base` text,
	`machine_id` text,
	`any_computer` integer DEFAULT false NOT NULL,
	`filters` text NOT NULL,
	`replay_key` text,
	`max_per_hour` integer NOT NULL,
	`max_age_seconds` integer NOT NULL,
	`created_at` integer NOT NULL,
	`schedule` text,
	`next_run_at` integer,
	CONSTRAINT `fk_webhooks_workspace_id_everyplace_workspaces_id_fk` FOREIGN KEY (`workspace_id`) REFERENCES `everyplace_workspaces`(`id`) ON DELETE CASCADE,
	CONSTRAINT `fk_webhooks_machine_id_everyplace_machines_id_fk` FOREIGN KEY (`machine_id`) REFERENCES `everyplace_machines`(`id`) ON DELETE SET NULL
);
--> statement-breakpoint
CREATE INDEX `account_userId_idx` ON `account` (`user_id`);--> statement-breakpoint
CREATE INDEX `computer_actions_machine_at_idx` ON `computer_actions` (`machine_id`,`at`);--> statement-breakpoint
CREATE INDEX `computer_sessions_updated_idx` ON `computer_sessions` (`updated_at`);--> statement-breakpoint
CREATE INDEX `computer_sessions_machine_epoch_updated_idx` ON `computer_sessions` (`machine_id`,`epoch`,`updated_at`);--> statement-breakpoint
CREATE INDEX `direct_limitations_workspace_at_idx` ON `direct_limitations` (`workspace_id`,`at`);--> statement-breakpoint
CREATE INDEX `direct_limitations_at_idx` ON `direct_limitations` (`at`);--> statement-breakpoint
CREATE INDEX `direct_limitations_contributed_at_idx` ON `direct_limitations` (`at`) WHERE "direct_limitations"."contributed" = 1;--> statement-breakpoint
CREATE UNIQUE INDEX `everyplace_items_name_idx` ON `everyplace_items` (`workspace_id`,`kind`,`name`);--> statement-breakpoint
CREATE INDEX `limitation_days_day_idx` ON `limitation_days` (`day`);--> statement-breakpoint
CREATE INDEX `everyplace_machines_workspace_idx` ON `everyplace_machines` (`workspace_id`);--> statement-breakpoint
CREATE INDEX `everyplace_pairings_workspace_idx` ON `everyplace_pairings` (`workspace_id`);--> statement-breakpoint
CREATE INDEX `everyplace_usage_day_idx` ON `everyplace_usage` (`day`);--> statement-breakpoint
CREATE INDEX `workflow_days_day_idx` ON `workflow_days` (`day`);--> statement-breakpoint
CREATE UNIQUE INDEX `everyplace_workspaces_user_name_idx` ON `everyplace_workspaces` (`user_id`,`name`);--> statement-breakpoint
CREATE UNIQUE INDEX `everyplace_workspaces_user_profile_idx` ON `everyplace_workspaces` (`user_id`,`import_profile`);--> statement-breakpoint
CREATE INDEX `everyplace_workspaces_primary_machine_idx` ON `everyplace_workspaces` (`primary_machine_id`);--> statement-breakpoint
CREATE INDEX `invitation_organizationId_idx` ON `invitation` (`organization_id`);--> statement-breakpoint
CREATE INDEX `invitation_email_idx` ON `invitation` (`email`);--> statement-breakpoint
CREATE INDEX `member_organizationId_idx` ON `member` (`organization_id`);--> statement-breakpoint
CREATE INDEX `member_userId_idx` ON `member` (`user_id`);--> statement-breakpoint
CREATE INDEX `oauthAccessToken_clientId_idx` ON `oauth_access_token` (`client_id`);--> statement-breakpoint
CREATE INDEX `oauthAccessToken_sessionId_idx` ON `oauth_access_token` (`session_id`);--> statement-breakpoint
CREATE INDEX `oauthAccessToken_userId_idx` ON `oauth_access_token` (`user_id`);--> statement-breakpoint
CREATE INDEX `oauthAccessToken_authorizationCodeId_idx` ON `oauth_access_token` (`authorization_code_id`);--> statement-breakpoint
CREATE INDEX `oauthAccessToken_refreshId_idx` ON `oauth_access_token` (`refresh_id`);--> statement-breakpoint
CREATE INDEX `oauthClient_userId_idx` ON `oauth_client` (`user_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `oauthClientResource_clientId_resourceId_uidx` ON `oauth_client_resource` (`client_id`,`resource_id`);--> statement-breakpoint
CREATE INDEX `oauthClientResource_clientId_idx` ON `oauth_client_resource` (`client_id`);--> statement-breakpoint
CREATE INDEX `oauthClientResource_resourceId_idx` ON `oauth_client_resource` (`resource_id`);--> statement-breakpoint
CREATE INDEX `oauthConsent_clientId_idx` ON `oauth_consent` (`client_id`);--> statement-breakpoint
CREATE INDEX `oauthConsent_userId_idx` ON `oauth_consent` (`user_id`);--> statement-breakpoint
CREATE INDEX `oauthRefreshToken_clientId_idx` ON `oauth_refresh_token` (`client_id`);--> statement-breakpoint
CREATE INDEX `oauthRefreshToken_sessionId_idx` ON `oauth_refresh_token` (`session_id`);--> statement-breakpoint
CREATE INDEX `oauthRefreshToken_userId_idx` ON `oauth_refresh_token` (`user_id`);--> statement-breakpoint
CREATE INDEX `oauthRefreshToken_authorizationCodeId_idx` ON `oauth_refresh_token` (`authorization_code_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `organization_slug_uidx` ON `organization` (`slug`);--> statement-breakpoint
CREATE INDEX `organization_tokens_workspace_idx` ON `organization_tokens` (`workspace_id`);--> statement-breakpoint
CREATE INDEX `passkey_userId_idx` ON `passkey` (`user_id`);--> statement-breakpoint
CREATE INDEX `passkey_credentialID_idx` ON `passkey` (`credential_id`);--> statement-breakpoint
CREATE INDEX `session_userId_idx` ON `session` (`user_id`);--> statement-breakpoint
CREATE INDEX `skill_activity_item` ON `skill_activity` (`item_id`,`id`);--> statement-breakpoint
CREATE INDEX `skill_exclusions_item_idx` ON `skill_exclusions` (`item_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `skill_recipient` ON `skill_grants` (`item_id`,`email`);--> statement-breakpoint
CREATE INDEX `skill_grants_email_member_idx` ON `skill_grants` (`email`,`member_id`);--> statement-breakpoint
CREATE INDEX `skill_grants_member_idx` ON `skill_grants` (`member_id`);--> statement-breakpoint
CREATE INDEX `skill_proposals_item_idx` ON `skill_proposals` (`item_id`);--> statement-breakpoint
CREATE INDEX `skill_proposals_grant_idx` ON `skill_proposals` (`grant_id`);--> statement-breakpoint
CREATE INDEX `skill_tokens_workspace_idx` ON `skill_tokens` (`workspace_id`);--> statement-breakpoint
CREATE INDEX `skill_tokens_item_idx` ON `skill_tokens` (`item_id`);--> statement-breakpoint
CREATE INDEX `teleproxy_actions_machine_idx` ON `teleproxy_actions` (`machine_id`);--> statement-breakpoint
CREATE INDEX `verification_identifier_idx` ON `verification` (`identifier`);--> statement-breakpoint
CREATE INDEX `vitehub_comment_forge_thread` ON `vitehub_comment_forge` (`thread_id`);--> statement-breakpoint
CREATE INDEX `vitehub_comment_forge_pull_request` ON `vitehub_comment_forge` (`repository`,`pull_request`);--> statement-breakpoint
CREATE INDEX `vitehub_comment_messages_thread` ON `vitehub_comment_messages` (`thread_id`,`created_at`);--> statement-breakpoint
CREATE UNIQUE INDEX `vitehub_comment_threads_scope_n` ON `vitehub_comment_threads` (`scope`,`n`);--> statement-breakpoint
CREATE UNIQUE INDEX `vitehub_comment_threads_scope_request` ON `vitehub_comment_threads` (`scope`,`request_id`);--> statement-breakpoint
CREATE INDEX `vitehub_comment_threads_subject` ON `vitehub_comment_threads` (`subject_kind`,`subject_id`);--> statement-breakpoint
CREATE INDEX `vitehub_comment_threads_status` ON `vitehub_comment_threads` (`status`,`updated_at`);--> statement-breakpoint
CREATE INDEX `webhook_deliveries_webhook_at_idx` ON `webhook_deliveries` (`webhook_id`,`at`);--> statement-breakpoint
CREATE UNIQUE INDEX `webhook_deliveries_replay_idx` ON `webhook_deliveries` (`webhook_id`,`replay_key`) WHERE "webhook_deliveries"."outcome" = 'accepted' AND "webhook_deliveries"."replay_key" IS NOT NULL;--> statement-breakpoint
CREATE INDEX `webhook_deliveries_pending_idx` ON `webhook_deliveries` (`state`,`at`) WHERE "webhook_deliveries"."state" IN ('queued', 'claimed');--> statement-breakpoint
CREATE INDEX `webhooks_workspace_idx` ON `webhooks` (`workspace_id`);--> statement-breakpoint
CREATE INDEX `webhooks_machine_idx` ON `webhooks` (`machine_id`);--> statement-breakpoint
CREATE INDEX `webhooks_next_run_idx` ON `webhooks` (`next_run_at`) WHERE "webhooks"."next_run_at" IS NOT NULL;--> statement-breakpoint
-- One membership per person and one pending invitation per email in each organization.
CREATE UNIQUE INDEX organization_membership ON member(organization_id, user_id);
--> statement-breakpoint
CREATE UNIQUE INDEX pending_invitation ON invitation(organization_id, email) WHERE status = 'pending';
--> statement-breakpoint
-- Drizzle does not track triggers. These keep revisions, releases and organization rows in step with each write.
CREATE TRIGGER everyplace_revision_insert AFTER INSERT ON everyplace_items
BEGIN
  UPDATE everyplace_workspaces SET revision = revision + 1 WHERE id = NEW.workspace_id;
END;
--> statement-breakpoint
CREATE TRIGGER everyplace_revision_update AFTER UPDATE ON everyplace_items
BEGIN
  UPDATE everyplace_workspaces SET revision = revision + 1 WHERE id = NEW.workspace_id;
END;
--> statement-breakpoint
CREATE TRIGGER everyplace_revision_delete AFTER DELETE ON everyplace_items
BEGIN
  UPDATE everyplace_workspaces SET revision = revision + 1 WHERE id = OLD.workspace_id;
END;
--> statement-breakpoint
CREATE TRIGGER everyplace_revoke_agent AFTER DELETE ON oauth_consent
BEGIN
  DELETE FROM oauth_refresh_token WHERE client_id = OLD.client_id AND user_id = OLD.user_id;
END;
--> statement-breakpoint
CREATE TRIGGER skill_exclusion_insert AFTER INSERT ON skill_exclusions
BEGIN
  UPDATE everyplace_workspaces SET revision = revision + 1
  WHERE id = (SELECT workspace_id FROM everyplace_machines WHERE id = NEW.machine_id);
END;
--> statement-breakpoint
CREATE TRIGGER skill_exclusion_delete AFTER DELETE ON skill_exclusions
WHEN EXISTS (SELECT 1 FROM everyplace_items WHERE id = OLD.item_id)
BEGIN
  UPDATE everyplace_workspaces SET revision = revision + 1
  WHERE id = (SELECT workspace_id FROM everyplace_machines WHERE id = OLD.machine_id);
END;
--> statement-breakpoint
CREATE TRIGGER skill_first_release AFTER INSERT ON everyplace_items
WHEN NEW.digest IS NOT NULL AND NEW.grant_id IS NULL
BEGIN
  INSERT INTO skill_releases(item_id, version, name, body, files, digest, publisher, created_at)
  VALUES (NEW.id, NEW.version, NEW.name, NEW.body, NEW.files, NEW.digest, NEW.publisher, NEW.updated_at);
END;
--> statement-breakpoint
CREATE TRIGGER skill_publish AFTER UPDATE ON everyplace_items
WHEN NEW.digest IS NOT NULL AND NEW.grant_id IS NULL AND (OLD.digest IS NULL OR NEW.version != OLD.version)
BEGIN
  INSERT INTO skill_releases(item_id, version, name, body, files, digest, publisher, created_at)
  VALUES (NEW.id, NEW.version, NEW.name, NEW.body, NEW.files, NEW.digest, NEW.publisher, NEW.updated_at);
  UPDATE everyplace_items SET version = NEW.version, name = NEW.name, body = NEW.body,
    files = NEW.files, digest = NEW.digest, updated_at = NEW.updated_at
  WHERE following AND grant_id IN (SELECT id FROM skill_grants WHERE item_id = NEW.id);
END;
--> statement-breakpoint
CREATE TRIGGER organization_library AFTER INSERT ON organization
BEGIN
  INSERT INTO everyplace_workspaces (id, user_id, name, created_at)
  VALUES (NEW.id, NEW.id, NEW.slug, NEW.created_at);
  INSERT INTO member (id, organization_id, user_id, role, created_at)
  VALUES ('mb_' || lower(hex(randomblob(10))), NEW.id, json_extract(NEW.metadata, '$.createdBy'), 'owner', NEW.created_at);
END;
--> statement-breakpoint
CREATE TRIGGER organization_cleanup AFTER DELETE ON organization
BEGIN
  DELETE FROM everyplace_workspaces WHERE id = OLD.id;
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
--> statement-breakpoint
CREATE TRIGGER skill_choose_computers AFTER INSERT ON everyplace_items WHEN NEW.opt_in
BEGIN
  INSERT INTO skill_exclusions(machine_id, item_id, agent, automatic)
  SELECT id, NEW.id, 'codex', true FROM everyplace_machines WHERE workspace_id = NEW.workspace_id
  UNION ALL SELECT id, NEW.id, 'claude', true FROM everyplace_machines WHERE workspace_id = NEW.workspace_id
  UNION ALL SELECT id, NEW.id, 'gemini', true FROM everyplace_machines WHERE workspace_id = NEW.workspace_id AND NEW.kind = 'instruction'
  UNION ALL SELECT id, NEW.id, 'antigravity', true FROM everyplace_machines WHERE workspace_id = NEW.workspace_id AND NEW.kind = 'instruction';
END;
--> statement-breakpoint
CREATE TRIGGER skill_choose_new_computer AFTER INSERT ON everyplace_machines
BEGIN
  INSERT INTO skill_exclusions(machine_id, item_id, agent, automatic)
  SELECT NEW.id, id, 'codex', true FROM everyplace_items WHERE workspace_id = NEW.workspace_id AND opt_in
  UNION ALL SELECT NEW.id, id, 'claude', true FROM everyplace_items WHERE workspace_id = NEW.workspace_id AND opt_in
  UNION ALL SELECT NEW.id, id, 'gemini', true FROM everyplace_items WHERE workspace_id = NEW.workspace_id AND opt_in AND kind = 'instruction'
  UNION ALL SELECT NEW.id, id, 'antigravity', true FROM everyplace_items WHERE workspace_id = NEW.workspace_id AND opt_in AND kind = 'instruction';
END;
--> statement-breakpoint
CREATE TRIGGER connection_inventory_revision_insert AFTER INSERT ON connection_inventory
WHEN EXISTS (SELECT 1 FROM everyplace_items WHERE workspace_id = NEW.workspace_id AND read_preference IS NOT NULL)
BEGIN
  UPDATE everyplace_workspaces SET revision = revision + 1 WHERE id = NEW.workspace_id;
END;
--> statement-breakpoint
CREATE TRIGGER connection_inventory_revision_update AFTER UPDATE OF apps ON connection_inventory
WHEN OLD.apps <> NEW.apps AND EXISTS (SELECT 1 FROM everyplace_items WHERE workspace_id = NEW.workspace_id AND read_preference IS NOT NULL)
BEGIN
  UPDATE everyplace_workspaces SET revision = revision + 1 WHERE id = NEW.workspace_id;
END;
--> statement-breakpoint
CREATE TRIGGER machine_sync_scope AFTER UPDATE OF skills_only ON everyplace_machines
WHEN OLD.skills_only <> NEW.skills_only
BEGIN
  UPDATE everyplace_workspaces SET revision = revision + 1 WHERE id = NEW.workspace_id;
END;
--> statement-breakpoint
CREATE TRIGGER skill_override_update AFTER UPDATE OF enabled, automatic ON skill_exclusions
WHEN OLD.enabled <> NEW.enabled OR OLD.automatic <> NEW.automatic
BEGIN
  UPDATE everyplace_workspaces SET revision = revision + 1
  WHERE id = (SELECT workspace_id FROM everyplace_machines WHERE id = NEW.machine_id);
END;
--> statement-breakpoint
CREATE TRIGGER skill_created AFTER INSERT ON everyplace_items WHEN NEW.authorship IS NOT NULL
BEGIN
  INSERT INTO skill_activity(item_id, version, event) VALUES (NEW.id, NEW.version, NEW.authorship);
END;
--> statement-breakpoint
CREATE TRIGGER skill_changed AFTER UPDATE OF authorship ON everyplace_items WHEN NEW.authorship IS NOT NULL
BEGIN
  INSERT INTO skill_activity(item_id, version, event) VALUES (NEW.id, NEW.version, NEW.authorship);
END;
--> statement-breakpoint
CREATE TRIGGER skill_proposed AFTER INSERT ON skill_proposals WHEN NEW.authorship IS NOT NULL
BEGIN
  INSERT INTO skill_activity(item_id, version, event) VALUES (NEW.item_id, NEW.version, NEW.authorship);
END;
