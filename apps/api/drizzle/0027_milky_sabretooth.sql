CREATE TABLE `backup_deletions` (
	`backup_id` text PRIMARY KEY NOT NULL,
	`server_id` text NOT NULL,
	`actor_user_id` text NOT NULL,
	`created_at` text NOT NULL
);
--> statement-breakpoint
CREATE TABLE `server_backup_policies` (
	`server_id` text PRIMARY KEY NOT NULL,
	`skip_unchanged` integer DEFAULT true NOT NULL,
	`exclusions_json` text DEFAULT '[]' NOT NULL,
	FOREIGN KEY (`server_id`) REFERENCES `local_servers`(`id`) ON UPDATE no action ON DELETE cascade
);
