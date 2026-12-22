CREATE TABLE `world_trash` (
	`id` text PRIMARY KEY NOT NULL,
	`server_id` text NOT NULL,
	`safety_backup_id` text NOT NULL,
	`actor_id` text,
	`name` text NOT NULL,
	`destination` text NOT NULL,
	`size_bytes` integer NOT NULL,
	`created_at` text NOT NULL,
	`can_rename` integer NOT NULL,
	`digest` text NOT NULL,
	`server_identity` text NOT NULL,
	`source_identity` text NOT NULL,
	`storage_identity` text NOT NULL,
	`stage_identity` text NOT NULL,
	`holding_identity` text NOT NULL,
	`copy_identity` text NOT NULL,
	`phase` text NOT NULL,
	`pending` integer NOT NULL,
	FOREIGN KEY (`server_id`) REFERENCES `local_servers`(`id`) ON UPDATE no action ON DELETE restrict,
	FOREIGN KEY (`safety_backup_id`) REFERENCES `local_server_backups`(`id`) ON UPDATE no action ON DELETE restrict,
	FOREIGN KEY (`actor_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE set null,
	CONSTRAINT "world_trash_phase_pending" CHECK(("world_trash"."pending" = 0 AND "world_trash"."phase" IN ('available','restored','purged')) OR ("world_trash"."pending" = 1 AND "world_trash"."phase" IN ('move-copy','move-park','move-clean','restore-copy','restore-publish','restore-clean','purging')))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `world_trash_one_pending` ON `world_trash` (`server_id`) WHERE "world_trash"."pending" = 1;--> statement-breakpoint
CREATE INDEX `world_trash_listing` ON `world_trash` (`server_id`,`created_at`);