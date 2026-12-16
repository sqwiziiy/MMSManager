CREATE TABLE `local_server_world_operations` (
	`id` text PRIMARY KEY NOT NULL,
	`server_id` text NOT NULL,
	`safety_backup_id` text NOT NULL,
	`actor_user_id` text,
	`source_path` text NOT NULL,
	`destination_path` text NOT NULL,
	`source_device` text NOT NULL,
	`source_inode` text NOT NULL,
	`previous_world_folders` text NOT NULL,
	`reserved_world_folders` text NOT NULL,
	`status` text NOT NULL,
	`created_at` text NOT NULL,
	`completed_at` text,
	FOREIGN KEY (`server_id`) REFERENCES `local_servers`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`safety_backup_id`) REFERENCES `local_server_backups`(`id`) ON UPDATE no action ON DELETE restrict,
	FOREIGN KEY (`actor_user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE set null,
	CONSTRAINT "local_server_world_operations_status_check" CHECK("local_server_world_operations"."status" IN ('prepared', 'completed', 'rolled-back', 'recovery-required'))
);
--> statement-breakpoint
CREATE INDEX `local_server_world_operations_status_idx` ON `local_server_world_operations` (`server_id`,`status`);