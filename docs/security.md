# Security and trust

## Who can do what?

The panel authenticates local accounts and authorizes requests on the server. An Administrator controls the panel, node enrollment and grants. Members have only their explicitly assigned server operations. A remote grant names **both the node and the server**; a similar name or ID on another node is not the same resource. Capabilities tell the UI what an agent implements, not what a user is authorized to do.

Grant view, console input, file writes, installing executable extensions, world restore and deletion separately and conservatively. Sending arbitrary Minecraft commands can grant broad game authority. Mods/plugins run code in the game JVM. Do not give either power to a user who merely needs logs. Revoke a grant or a compromised account promptly. New requests and ongoing protected reads are checked by the panel; revocation cannot recall bytes already delivered or undo an operation accepted earlier. A tour is not a permission check or a way to invoke an operation.

## Host boundary

Run the panel and installed agent services under dedicated unprivileged accounts. Use a maintained TLS reverse proxy for remote access; do not expose the internal API or Vite. Enrollment uses an expiring one-time ticket. Transfer it privately, keep its file owner-only, and never put its contents into command arguments, screenshots, logs or URLs. A private CA is a trust anchor, not a reason to bypass certificate validation. Separate the signing public key used to verify packages from the CA used to verify the panel's hostname.

On a node the game, transport and supervisor use one dedicated Unix UID in the supplied deployment. Separate processes and systemd services do **not** isolate mutually untrusted JARs, plugins, worlds containing executable server content or tenants from that account. Use trusted artifacts; isolate mutually untrusted workloads under different OS identities and appropriately separated hosts/containers. Node JAR installation requires [an operator-approved artifact digest](../apps/agent/README.md#authorize-individual-jars-on-the-node); the UI cannot approve an arbitrary binary on behalf of the node operator.

Protect the private data directory, session material, identity database, CA configuration, release trust pin and backups. Never share raw production databases, credentials or private logs when reporting a problem. There is no SSH or RCON provider, root shell, or automatic remote software upgrade. This alpha is not a security certification or a WAN deployment recommendation.
