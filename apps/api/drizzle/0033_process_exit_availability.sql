ALTER TABLE `local_server_runtime` ADD `exit_code_unavailable` integer DEFAULT false NOT NULL;
--> statement-breakpoint
-- Older launches reset last_exit_code. Do not invent a numeric code when
-- the session history only establishes that a previous session ended.
UPDATE local_server_runtime
SET exit_code_unavailable = 1
WHERE last_exit_code IS NULL AND (status = 'crashed' OR EXISTS (
  SELECT 1 FROM local_server_sessions AS s
  WHERE s.server_id = local_server_runtime.server_id AND s.ended_at IS NOT NULL AND s.outcome IN ('stopped', 'crashed')
) OR EXISTS (
  SELECT 1 FROM local_server_events AS e
  WHERE e.server_id = local_server_runtime.server_id AND e.action = 'server-unmanaged-process-cleared'
));
