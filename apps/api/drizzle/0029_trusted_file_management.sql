INSERT INTO local_server_events (server_id, actor_user_id, action, outcome, occurred_at, detail)
SELECT server_id, NULL, 'server-access-trusted-management-revoked', 'success', strftime('%Y-%m-%dT%H:%M:%fZ', 'now'),
  json_object('memberUserId', user_id, 'manageFiles', manage_files, 'manageMods', manage_mods)
FROM server_access_grants WHERE manage_files = 1 OR manage_mods = 1;
--> statement-breakpoint
UPDATE server_access_grants SET manage_files = 0, manage_mods = 0,
  updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
WHERE manage_files = 1 OR manage_mods = 1;
