-- Disjoint tiers. A child is removed only in the same transaction that writes its parent.
CREATE TABLE history_v2_bins (
  node TEXT NOT NULL, scope TEXT NOT NULL, tier INTEGER NOT NULL CHECK(tier IN (0,1,2)),
  at INTEGER NOT NULL, end INTEGER NOT NULL CHECK(end>at), rev INTEGER NOT NULL DEFAULT 0,
  samples INTEGER NOT NULL DEFAULT 0, covered INTEGER NOT NULL DEFAULT 0,
  cpu_n INTEGER NOT NULL DEFAULT 0, cpu_sum REAL NOT NULL DEFAULT 0, cpu_peak REAL,
  ram_n INTEGER NOT NULL DEFAULT 0, ram_sum REAL NOT NULL DEFAULT 0, ram_peak REAL,
  players_n INTEGER NOT NULL DEFAULT 0, players_sum REAL NOT NULL DEFAULT 0, players_peak REAL,
  running INTEGER NOT NULL DEFAULT 0, starts INTEGER NOT NULL DEFAULT 0, stops INTEGER NOT NULL DEFAULT 0,
  crashes INTEGER NOT NULL DEFAULT 0, disk_peak REAL, rx REAL, tx REAL,
  PRIMARY KEY(node,scope,tier,at)
) WITHOUT ROWID;
--> statement-breakpoint
CREATE INDEX history_v2_retention ON history_v2_bins(tier,at);
--> statement-breakpoint
CREATE TABLE history_v2_config (
  id INTEGER PRIMARY KEY CHECK(id=1), ready INTEGER NOT NULL DEFAULT 0, zone TEXT, minute_days INTEGER NOT NULL DEFAULT 30,
  hour_days INTEGER NOT NULL DEFAULT 365, day_days INTEGER, quota INTEGER NOT NULL DEFAULT 2048,
  bins INTEGER NOT NULL DEFAULT 0, pressure INTEGER NOT NULL DEFAULT 0, cleared INTEGER NOT NULL DEFAULT 0,
  frozen_min INTEGER NOT NULL DEFAULT 0, frozen_hour INTEGER NOT NULL DEFAULT 0, frozen_day INTEGER NOT NULL DEFAULT 0
);
--> statement-breakpoint
INSERT INTO history_v2_config(id) VALUES(1);
--> statement-breakpoint
CREATE TRIGGER history_v2_inc AFTER INSERT ON history_v2_bins BEGIN UPDATE history_v2_config SET bins=bins+1 WHERE id=1; END;
--> statement-breakpoint
CREATE TRIGGER history_v2_dec AFTER DELETE ON history_v2_bins BEGIN UPDATE history_v2_config SET bins=bins-1 WHERE id=1; END;
--> statement-breakpoint
CREATE TRIGGER history_v2_remove_node AFTER DELETE ON agent_nodes BEGIN DELETE FROM history_v2_bins WHERE node=OLD.id; END;
--> statement-breakpoint
CREATE TABLE history_v2_outages (
  node TEXT NOT NULL REFERENCES agent_nodes(id) ON DELETE CASCADE, started INTEGER NOT NULL,
  ended INTEGER, reason TEXT NOT NULL, PRIMARY KEY(node,started)
) WITHOUT ROWID;
--> statement-breakpoint
CREATE INDEX history_v2_outage_end ON history_v2_outages(ended);
--> statement-breakpoint
CREATE TRIGGER history_v2_add_outage AFTER INSERT ON remote_telemetry_outages
WHEN (SELECT ready=1 AND NEW.started>=cleared AND bins*1024<quota*1048576 FROM history_v2_config WHERE id=1) BEGIN
  INSERT OR IGNORE INTO history_v2_outages VALUES(NEW.node,NEW.started,NEW.ended,NEW.reason);
END;
--> statement-breakpoint
CREATE TRIGGER history_v2_closed_outage AFTER UPDATE ON remote_telemetry_outages BEGIN
  UPDATE history_v2_outages SET ended=NEW.ended,reason=NEW.reason WHERE node=NEW.node AND started=NEW.started;
END;
--> statement-breakpoint
CREATE TRIGGER history_v2_outage_inc AFTER INSERT ON history_v2_outages BEGIN UPDATE history_v2_config SET bins=bins+1 WHERE id=1; END;
--> statement-breakpoint
CREATE TRIGGER history_v2_outage_dec AFTER DELETE ON history_v2_outages BEGIN UPDATE history_v2_config SET bins=bins-1 WHERE id=1; END;
--> statement-breakpoint
CREATE TRIGGER history_v2_outage_pressure AFTER INSERT ON remote_telemetry_outages
WHEN (SELECT ready=1 AND bins*1024>=quota*1048576 FROM history_v2_config WHERE id=1) BEGIN
  UPDATE history_v2_config SET pressure=1 WHERE id=1 AND pressure=0;
END;
--> statement-breakpoint
CREATE INDEX history_v2_remote_at ON remote_telemetry_minutes(at);
--> statement-breakpoint
CREATE INDEX history_v2_local_min ON machine_minute_rollups(minute_start);
--> statement-breakpoint
CREATE INDEX history_v2_local_raw ON machine_samples(collected_at);
--> statement-breakpoint
CREATE INDEX history_v2_local_day ON machine_day_rollups(last_sample_at);
--> statement-breakpoint
CREATE INDEX history_v2_disk_at ON machine_storage_samples(collected_at);
--> statement-breakpoint
CREATE INDEX history_v2_status_at ON local_server_status_samples(checked_at);
--> statement-breakpoint
CREATE TRIGGER history_v2_quota_notice AFTER UPDATE OF pressure ON history_v2_config
WHEN OLD.pressure=0 AND NEW.pressure=1 BEGIN
  INSERT INTO security_audit_events(actor_user_id,action,outcome,occurred_at)
  VALUES(NULL,'history.storage-quota','failure',strftime('%Y-%m-%dT%H:%M:%fZ','now'));
END;
