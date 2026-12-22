ALTER TABLE local_server_backup_restores ADD COLUMN root_identity TEXT;
--> statement-breakpoint
ALTER TABLE local_server_backup_restores ADD COLUMN original_identity TEXT;
--> statement-breakpoint
ALTER TABLE local_server_backup_restores ADD COLUMN staged_identity TEXT;
