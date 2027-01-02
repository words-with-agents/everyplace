DROP INDEX `account_provider_account_idx`;--> statement-breakpoint
DROP INDEX `passkey_credentialID_idx`;--> statement-breakpoint
CREATE UNIQUE INDEX `account_providerId_accountId_uidx` ON `account` (`provider_id`,`account_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `passkey_credentialID_uidx` ON `passkey` (`credential_id`);