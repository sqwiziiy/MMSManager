CREATE TABLE `server_file_access` (
	`server_id` text NOT NULL,
	`user_id` text NOT NULL,
	`operations` text NOT NULL,
	`rules` text NOT NULL,
	`revision` integer NOT NULL,
	`updated_at` text NOT NULL,
	`updated_by` text,
	PRIMARY KEY(`server_id`, `user_id`),
	FOREIGN KEY (`server_id`) REFERENCES `local_servers`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`updated_by`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE set null,
	CONSTRAINT "server_file_access_revision_check" CHECK("server_file_access"."revision" > 0),
	CONSTRAINT "server_file_access_json_check" CHECK(json_valid("server_file_access"."operations") AND json_valid("server_file_access"."rules"))
);
--> statement-breakpoint
INSERT INTO server_file_access (server_id, user_id, operations, rules, revision, updated_at, updated_by)
SELECT g.server_id, g.user_id, '["list","read","download"]',
  '[{"operation":"list","path":"","scope":"subtree","effect":"allow"},{"operation":"read","path":"","scope":"subtree","effect":"allow"},{"operation":"download","path":"","scope":"subtree","effect":"allow"}]',
  1, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), NULL
FROM server_access_grants g
JOIN local_servers s ON s.id = g.server_id
JOIN users u ON u.id = g.user_id
WHERE g.view_server = 1 AND g.view_files = 1 AND u.role = 'member'
  AND s.source = 'created' AND s.managed = 1 AND s.removed_at IS NULL;
