# How requests reach a game

| Component | Runs on | Responsibility |
| --- | --- | --- |
| [React/Vite WebUI](../apps/web) | The user's browser | One workspace for Local and Agent servers; renders authorized operations and supported capabilities. |
| [Fastify panel](../apps/api/src) | Control host | User sessions, role/grant checks, CSRF, scheduling for local servers, audit, panel SQLite and current/history views. It can serve the compiled WebUI from the same origin. |
| [Local Provider](../apps/api/src/providers) | Control host | Typed services for managed servers here; coordinates process ownership, filesystem checks, backup/restore and operation locks without a remote agent. |
| [Agent transport](../apps/agent/src) | Each remote game host | Establishes outbound authenticated HTTPS/WSS, carries receipts, host readings and console updates. Bulk files use a separate authenticated channel. |
| [Runtime supervisor](../apps/api/src/nodes/runtime-supervisor.ts) | Same remote host | Owns that node's private registry, command journal, Java processes, game files and backups. Reuses local server services. The transport does not own Minecraft's lifetime. |

**A read:** the panel checks the session and the resource's scope. A local request goes through local services; a remote request uses both the owning node ID and its server ID. Unsupported or disconnected routes do not fall back to another machine's server. Cached metadata is not live game state.

**A change:** the server checks authorization, provider capabilities, preconditions and appropriate locks. Runtime dispatch binds the operation to an identity and generation; the supervisor records accepted work and its result. A dropped connection can produce an unknown result. Receipts may establish that result later, but pending mutations are not reissued on a guess. Node schedules run on the node when the panel connection is down; missed work is not blindly replayed.

**Storage:** local games live under the control host's managed root. Remote game data, archives and operation state live on their game nodes. The panel stores its own identities, grants, audit, settings and synchronized statistics. Losing telemetry creates gaps, not synthetic zeros or Minecraft stop events.

For protocol details, limits, and service separation read the [agent design and setup guide](../apps/agent/README.md). The [workspace contracts](../packages/shared/src), [API routes](../apps/api/src/routes.ts) and [node handlers](../apps/api/src/nodes) are the implementation reference. A provider capability is **not** a grant: both support and current authorization are required.
