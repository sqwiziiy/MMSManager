CREATE TABLE remote_access_revisions (
 node TEXT NOT NULL REFERENCES agent_nodes(id) ON DELETE CASCADE,
 server TEXT NOT NULL, revision INTEGER NOT NULL CHECK(revision>=0),
 PRIMARY KEY(node,server)
);
--> statement-breakpoint
CREATE TABLE remote_access_grants (
 node TEXT NOT NULL, server TEXT NOT NULL,
 user TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, permissions TEXT NOT NULL,
 PRIMARY KEY(node,server,user),
 FOREIGN KEY(node,server) REFERENCES remote_access_revisions(node,server) ON DELETE CASCADE
);
--> statement-breakpoint
CREATE INDEX remote_grants_user ON remote_access_grants(user,node,server);

--> statement-breakpoint
CREATE TABLE remote_data_owners(node TEXT NOT NULL REFERENCES agent_nodes(id) ON DELETE CASCADE,server TEXT NOT NULL,operation TEXT NOT NULL,user TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,kind TEXT NOT NULL, admitted INTEGER NOT NULL, PRIMARY KEY(node,server,operation));
--> statement-breakpoint
CREATE TABLE remote_access_fences (
 node TEXT NOT NULL REFERENCES agent_nodes(id) ON DELETE CASCADE, server TEXT NOT NULL,
 operation TEXT NOT NULL, kind TEXT NOT NULL, PRIMARY KEY(node,server)
);
--> statement-breakpoint
CREATE TABLE remote_panel_tickets(id TEXT PRIMARY KEY,node TEXT NOT NULL REFERENCES agent_nodes(id) ON DELETE CASCADE,server TEXT NOT NULL,actor TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,digest TEXT NOT NULL,expires INTEGER NOT NULL);
