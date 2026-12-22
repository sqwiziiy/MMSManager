CREATE TABLE server_delegation_revision (node TEXT NOT NULL, server TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(node,server));
--> statement-breakpoint
CREATE TABLE server_delegation (node TEXT NOT NULL, server TEXT NOT NULL, user TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, permissions TEXT NOT NULL, trusted INTEGER NOT NULL DEFAULT 0 CHECK(trusted IN (0,1)), PRIMARY KEY(node,server,user));
--> statement-breakpoint
CREATE INDEX server_delegation_user ON server_delegation(user,node,server);
--> statement-breakpoint
CREATE TABLE schedule_proposals (id TEXT PRIMARY KEY,node TEXT NOT NULL,server TEXT NOT NULL,user TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,action TEXT NOT NULL,operation TEXT NOT NULL,description TEXT NOT NULL,created INTEGER NOT NULL);
--> statement-breakpoint
CREATE INDEX schedule_proposals_scope ON schedule_proposals(node,server,created);
--> statement-breakpoint
CREATE TABLE delegated_transfers (id TEXT NOT NULL,node TEXT NOT NULL,server TEXT NOT NULL,user TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,operation TEXT NOT NULL,extended INTEGER NOT NULL,expires INTEGER NOT NULL,PRIMARY KEY(node,server,user,id));
--> statement-breakpoint
CREATE TABLE retained_delegation (node TEXT NOT NULL, server TEXT NOT NULL, user TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, epoch TEXT NOT NULL, identity TEXT NOT NULL, PRIMARY KEY(node,server,user));
--> statement-breakpoint
CREATE TRIGGER delegation_local_restore AFTER UPDATE OF removed_at ON local_servers WHEN NEW.removed_at IS NULL AND OLD.removed_at IS NOT NULL BEGIN DELETE FROM retained_delegation WHERE node='local' AND server=NEW.id; UPDATE server_delegation_revision SET revision=revision+1 WHERE node='local' AND server=NEW.id; END;
--> statement-breakpoint
CREATE TRIGGER delegation_local_discard AFTER UPDATE OF registration_discarded_at ON local_servers WHEN NEW.registration_discarded_at IS NOT NULL BEGIN DELETE FROM retained_delegation WHERE node='local' AND server=NEW.id; END;
--> statement-breakpoint
CREATE TRIGGER delegation_remote_cleanup AFTER DELETE ON remote_access_fences BEGIN DELETE FROM retained_delegation WHERE node=OLD.node AND server=OLD.server; END;
--> statement-breakpoint
CREATE TRIGGER delegation_remote_retire AFTER INSERT ON remote_access_fences BEGIN DELETE FROM retained_delegation WHERE node=NEW.node AND server=NEW.server;
INSERT INTO retained_delegation SELECT g.node,g.server,g.user,NEW.operation,'' FROM server_delegation g WHERE NEW.kind='serverUnregister' AND g.node=NEW.node AND g.server=NEW.server AND g.trusted=1 AND EXISTS(SELECT 1 FROM json_each(g.permissions) WHERE value='registration.restore');
DELETE FROM server_delegation WHERE node=NEW.node AND server=NEW.server; DELETE FROM schedule_proposals WHERE node=NEW.node AND server=NEW.server; DELETE FROM delegated_transfers WHERE node=NEW.node AND server=NEW.server; UPDATE server_delegation_revision SET revision=revision+1 WHERE node=NEW.node AND server=NEW.server; END;
--> statement-breakpoint
CREATE TRIGGER delegation_remote_retire_update AFTER UPDATE ON remote_access_fences BEGIN DELETE FROM retained_delegation WHERE node=NEW.node AND server=NEW.server;
INSERT INTO retained_delegation SELECT g.node,g.server,g.user,NEW.operation,'' FROM server_delegation g WHERE NEW.kind='serverUnregister' AND g.node=NEW.node AND g.server=NEW.server AND g.trusted=1 AND EXISTS(SELECT 1 FROM json_each(g.permissions) WHERE value='registration.restore');
DELETE FROM server_delegation WHERE node=NEW.node AND server=NEW.server; DELETE FROM schedule_proposals WHERE node=NEW.node AND server=NEW.server; DELETE FROM delegated_transfers WHERE node=NEW.node AND server=NEW.server; UPDATE server_delegation_revision SET revision=revision+1 WHERE node=NEW.node AND server=NEW.server; END;
--> statement-breakpoint
CREATE TRIGGER delegation_local_retire AFTER UPDATE OF removed_at ON local_servers WHEN NEW.removed_at IS NOT NULL AND OLD.removed_at IS NULL BEGIN DELETE FROM server_delegation WHERE node='local' AND server=NEW.id; DELETE FROM schedule_proposals WHERE node='local' AND server=NEW.id; DELETE FROM server_access_grants WHERE server_id=NEW.id; DELETE FROM server_file_access WHERE server_id=NEW.id; UPDATE server_delegation_revision SET revision=revision+1 WHERE node='local' AND server=NEW.id; END;
