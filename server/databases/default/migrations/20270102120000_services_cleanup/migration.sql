-- What `@vite-hub/connections` keeps for a service goes away with the row of the service, also when its account is deleted and
-- while online services are off. A trigger needs its tables, so they are made here, exactly as the library makes them on first use.
CREATE TABLE IF NOT EXISTS `vitehub_owned_connection_state` (owner_id TEXT NOT NULL, name TEXT NOT NULL, status TEXT NOT NULL, account_id TEXT, account_email TEXT, scopes TEXT NOT NULL, connected_at TEXT, refreshed_at TEXT, updated_at TEXT NOT NULL, chatgpt TEXT, PRIMARY KEY (owner_id, name));
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS `vitehub_owned_connection_authorizations` (owner_id TEXT NOT NULL, state TEXT NOT NULL, name TEXT NOT NULL, actor TEXT NOT NULL, verifier TEXT NOT NULL, redirect_uri TEXT NOT NULL, expires_at INTEGER NOT NULL, chatgpt TEXT, client TEXT, url TEXT, PRIMARY KEY (owner_id, state));
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS `vitehub_owned_connection_approvals` (owner_id TEXT NOT NULL, sequence INTEGER PRIMARY KEY, id TEXT NOT NULL, name TEXT NOT NULL, actor TEXT NOT NULL, action TEXT NOT NULL, input TEXT NOT NULL, status TEXT NOT NULL, trace_id TEXT, invocation_id TEXT, created_at TEXT NOT NULL, decided_at TEXT, decided_by TEXT, error TEXT, execution_expires_at TEXT, UNIQUE (owner_id, id));
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS `vitehub_owned_connection_refresh_leases` (owner_id TEXT NOT NULL, name TEXT NOT NULL, owner TEXT NOT NULL, revision TEXT NOT NULL, expires_at INTEGER NOT NULL, PRIMARY KEY (owner_id, name));
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS `vitehub_connection_oauth_refs` (namespace TEXT NOT NULL, name TEXT NOT NULL, key TEXT NOT NULL, revision TEXT NOT NULL, PRIMARY KEY (namespace, key, name));
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS `vitehub_env_secrets` (namespace TEXT NOT NULL, key TEXT NOT NULL, payload TEXT NOT NULL, revision TEXT NOT NULL, updated_at TEXT NOT NULL, preview TEXT, PRIMARY KEY (namespace, key));
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS `vitehub_env_activity` (sequence INTEGER PRIMARY KEY, namespace TEXT NOT NULL, key TEXT NOT NULL, id TEXT NOT NULL UNIQUE, payload TEXT NOT NULL);
--> statement-breakpoint
-- The record of what ran in services that people disconnected before this.
DELETE FROM vitehub_env_activity WHERE namespace LIKE 'connections:%' AND NOT EXISTS (SELECT 1 FROM services WHERE user_id = substr(namespace, 13) AND key = 'connection/' || id);
--> statement-breakpoint
CREATE TRIGGER service_cleanup AFTER DELETE ON services
BEGIN
  DELETE FROM vitehub_owned_connection_state WHERE owner_id = OLD.user_id AND name = OLD.id;
  DELETE FROM vitehub_owned_connection_authorizations WHERE owner_id = OLD.user_id AND name = OLD.id;
  DELETE FROM vitehub_owned_connection_approvals WHERE owner_id = OLD.user_id AND name = OLD.id;
  DELETE FROM vitehub_owned_connection_refresh_leases WHERE owner_id = OLD.user_id AND name = OLD.id;
  DELETE FROM vitehub_env_activity WHERE namespace = 'connections:' || OLD.user_id AND key = 'connection/' || OLD.id;
  DELETE FROM vitehub_env_secrets WHERE namespace = 'connections:' || OLD.user_id AND key = 'connection/' || OLD.id;
  -- Two services at one address share what Everyplace read about its sign-in, so that goes with the last of them.
  DELETE FROM vitehub_env_secrets WHERE namespace = 'connections:' || OLD.user_id AND key IN (
    SELECT key FROM vitehub_connection_oauth_refs AS mine WHERE namespace = 'connections:' || OLD.user_id AND name = OLD.id
      AND NOT EXISTS (SELECT 1 FROM vitehub_connection_oauth_refs AS other WHERE other.namespace = mine.namespace AND other.key = mine.key AND other.name <> OLD.id)
  );
  DELETE FROM vitehub_connection_oauth_refs WHERE namespace = 'connections:' || OLD.user_id AND name = OLD.id;
  -- Nothing stays sealed for a person without services, whatever its name is.
  DELETE FROM vitehub_env_secrets WHERE namespace = 'connections:' || OLD.user_id AND NOT EXISTS (SELECT 1 FROM services WHERE user_id = OLD.user_id);
END;
--> statement-breakpoint
-- Something that was still running when a service went away writes nothing for it afterwards.
CREATE TRIGGER service_gone_state BEFORE INSERT ON vitehub_owned_connection_state
WHEN NOT EXISTS (SELECT 1 FROM services WHERE id = NEW.name AND user_id = NEW.owner_id)
BEGIN
  SELECT RAISE(IGNORE);
END;
--> statement-breakpoint
CREATE TRIGGER service_gone_authorizations BEFORE INSERT ON vitehub_owned_connection_authorizations
WHEN NOT EXISTS (SELECT 1 FROM services WHERE id = NEW.name AND user_id = NEW.owner_id)
BEGIN
  SELECT RAISE(IGNORE);
END;
--> statement-breakpoint
CREATE TRIGGER service_gone_approvals BEFORE INSERT ON vitehub_owned_connection_approvals
WHEN NOT EXISTS (SELECT 1 FROM services WHERE id = NEW.name AND user_id = NEW.owner_id)
BEGIN
  SELECT RAISE(IGNORE);
END;
--> statement-breakpoint
CREATE TRIGGER service_gone_refresh_leases BEFORE INSERT ON vitehub_owned_connection_refresh_leases
WHEN NOT EXISTS (SELECT 1 FROM services WHERE id = NEW.name AND user_id = NEW.owner_id)
BEGIN
  SELECT RAISE(IGNORE);
END;
--> statement-breakpoint
CREATE TRIGGER service_gone_oauth_refs BEFORE INSERT ON vitehub_connection_oauth_refs
WHEN NEW.namespace LIKE 'connections:%' AND NOT EXISTS (SELECT 1 FROM services WHERE id = NEW.name AND user_id = substr(NEW.namespace, 13))
BEGIN
  SELECT RAISE(IGNORE);
END;
--> statement-breakpoint
-- What services share is written after the name of the service that uses it, in `vitehub_connection_oauth_refs`.
CREATE TRIGGER service_gone_env_secrets BEFORE INSERT ON vitehub_env_secrets
WHEN NEW.namespace LIKE 'connections:%'
  AND NOT EXISTS (SELECT 1 FROM services WHERE user_id = substr(NEW.namespace, 13) AND NEW.key = 'connection/' || id)
  AND NOT EXISTS (SELECT 1 FROM vitehub_connection_oauth_refs WHERE namespace = NEW.namespace AND key = NEW.key)
BEGIN
  SELECT RAISE(IGNORE);
END;
--> statement-breakpoint
CREATE TRIGGER service_gone_env_activity BEFORE INSERT ON vitehub_env_activity
WHEN NEW.namespace LIKE 'connections:%' AND NOT EXISTS (SELECT 1 FROM services WHERE user_id = substr(NEW.namespace, 13) AND NEW.key = 'connection/' || id)
BEGIN
  SELECT RAISE(IGNORE);
END;
