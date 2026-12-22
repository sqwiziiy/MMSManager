CREATE TABLE remote_commands (
 id TEXT PRIMARY KEY NOT NULL, node TEXT NOT NULL REFERENCES agent_nodes(id) ON DELETE CASCADE,
 session TEXT NOT NULL, deadline INTEGER NOT NULL, action TEXT NOT NULL, generation TEXT,
 status TEXT NOT NULL CHECK(status IN ('queued','received','succeeded','failed','unknown','expired')),
 error TEXT, server_id TEXT, created INTEGER NOT NULL, key_fingerprint TEXT NOT NULL
);
--> statement-breakpoint
CREATE INDEX remote_commands_node_status ON remote_commands(node,status,created);
--> statement-breakpoint
CREATE TABLE remote_inventory (node TEXT PRIMARY KEY NOT NULL REFERENCES agent_nodes(id) ON DELETE CASCADE, inventory TEXT NOT NULL);
