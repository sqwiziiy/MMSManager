CREATE TABLE remote_telemetry_latest (node TEXT PRIMARY KEY NOT NULL REFERENCES agent_nodes(id) ON DELETE CASCADE, at INTEGER NOT NULL, received INTEGER NOT NULL, sample TEXT NOT NULL);
--> statement-breakpoint
CREATE TABLE remote_telemetry_minutes (node TEXT NOT NULL REFERENCES agent_nodes(id) ON DELETE CASCADE, scope TEXT NOT NULL, at INTEGER NOT NULL, rev INTEGER NOT NULL, body TEXT NOT NULL, PRIMARY KEY(node,scope,at)) WITHOUT ROWID;
--> statement-breakpoint
CREATE INDEX remote_telemetry_retention ON remote_telemetry_minutes(node,at);
--> statement-breakpoint
CREATE TABLE remote_telemetry_events (node TEXT NOT NULL REFERENCES agent_nodes(id) ON DELETE CASCADE, id TEXT NOT NULL, server TEXT NOT NULL, at INTEGER NOT NULL, kind TEXT NOT NULL, PRIMARY KEY(node,id));
--> statement-breakpoint
CREATE INDEX remote_telemetry_events_time ON remote_telemetry_events(node,at);
--> statement-breakpoint
CREATE TABLE remote_telemetry_outages (node TEXT NOT NULL REFERENCES agent_nodes(id) ON DELETE CASCADE, started INTEGER NOT NULL, ended INTEGER, reason TEXT NOT NULL DEFAULT 'transport', PRIMARY KEY(node,started));
--> statement-breakpoint
CREATE UNIQUE INDEX remote_telemetry_outage_open ON remote_telemetry_outages(node) WHERE ended IS NULL;
