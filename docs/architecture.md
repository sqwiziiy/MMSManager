# How requests reach a game

| Component | Runs on | Responsibility |
| --- | --- | --- |
| [React/Vite WebUI](../apps/web) | The user's browser | One node-based workspace; shows only supported, authorized operations. |
| [Fastify panel](../apps/api/src) | Control host | User sessions, role/grant checks, CSRF, audit, panel SQLite, node coordination and current/history views. No game scheduler, Java discovery or game process ownership in controller mode. It can serve the compiled WebUI from the same origin. |
| [Shared game services](../apps/api/src/providers) | Game node; also old source deployments in explicit legacy mode | Coordinate game-process ownership, checked filesystem access, backup/restore and operation locks. Not a game executor inside the controller. |
| [Agent transport](../apps/agent/src) | Each enrolled game host | Establishes outbound authenticated HTTPS/WSS, carries receipts, host readings and console updates. Bulk files use a separate authenticated channel. |
| [Runtime supervisor](../apps/api/src/nodes/runtime-supervisor.ts) | Same game host | Owns that node's private registry, command journal, Java processes, game files and backups. Reuses local server services. The transport does not own Minecraft's lifetime. |

**A read:** the panel checks the session and the resource's scope. A game request uses both the owning node ID and its server ID, even if panel and node share a physical machine. Unsupported or disconnected routes do not fall back to another machine's server. Cached metadata is not live game state.

**A change:** the server checks authorization, provider capabilities, preconditions and appropriate locks. Runtime dispatch binds the operation to an identity and generation; the supervisor records accepted work and its result. A dropped connection can produce an unknown result. Receipts may establish that result later, but pending mutations are not reissued on a guess. Node schedules run on the node when the panel connection is down; missed work is not blindly replayed.

**Storage:** game files, archives and operation state live on the owning node. Legacy source deployments retain a separately selected local mode until an explicit [offline handoff](node-migration.ru.md). The panel stores its own identities, grants, audit, settings and synchronized statistics. Losing telemetry creates gaps, not synthetic zeros or Minecraft stop events.

For protocol details, limits, and service separation read the [agent design and setup guide](../apps/agent/README.md). The [workspace contracts](../packages/shared/src), [API routes](../apps/api/src/routes.ts) and [node handlers](../apps/api/src/nodes) are the implementation reference. A provider capability is **not** a grant: both support and current authorization are required.
