CREATE TABLE `file_limit_settings` (
	`id` integer PRIMARY KEY NOT NULL,
	`text_bytes` integer NOT NULL,
	`download_bytes` integer NOT NULL,
	`upload_bytes` integer NOT NULL,
	`batch_bytes` integer NOT NULL,
	`updated_at` text NOT NULL,
	CONSTRAINT "file_limit_singleton_check" CHECK("file_limit_settings"."id" = 1),
	CONSTRAINT "file_limit_text_check" CHECK("file_limit_settings"."text_bytes" BETWEEN 1024 AND 2097152),
	CONSTRAINT "file_limit_download_check" CHECK("file_limit_settings"."download_bytes" BETWEEN 1024 AND 1073741824),
	CONSTRAINT "file_limit_upload_check" CHECK("file_limit_settings"."upload_bytes" BETWEEN 1024 AND 268435456),
	CONSTRAINT "file_limit_batch_check" CHECK("file_limit_settings"."batch_bytes" BETWEEN "file_limit_settings"."upload_bytes" AND 1073741824)
);
--> statement-breakpoint
INSERT INTO file_limit_settings (id, text_bytes, download_bytes, upload_bytes, batch_bytes, updated_at)
VALUES (1, 524288, 16777216, 67108864, 268435456, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'));
