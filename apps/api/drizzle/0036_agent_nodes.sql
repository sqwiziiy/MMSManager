CREATE TABLE `agent_nodes` (
	`id` text PRIMARY KEY NOT NULL,
	`name` text NOT NULL,
	`ticket_hash` text,
	`ticket_until` integer,
	`public_key` text,
	`enrolled_at` integer,
	`nonce` text,
	`last_seen` integer,
	`reported_protocol` integer,
	`host_json` text,
	`servers_json` text DEFAULT '[]' NOT NULL,
	`inventory_state` text DEFAULT 'unconfigured' NOT NULL,
	`revoked` integer DEFAULT false NOT NULL,
	CONSTRAINT "agent_nodes_revoked_check" CHECK("agent_nodes"."revoked" IN (0,1)),
	CONSTRAINT "agent_nodes_inventory_state_check" CHECK("agent_nodes"."inventory_state" IN ('ready','unconfigured','unavailable'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `agent_nodes_public_key_unique` ON `agent_nodes` (`public_key`);