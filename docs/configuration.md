# Configure the panel

Set environment values for the **panel service**, not in a public WebUI directory. The defaults below are for a fresh Linux account. All paths refer to that account's machine.

| Setting | Meaning |
| --- | --- |
| `MMSMANAGER_DATA_DIR` | Private database, configuration, local archives and default server storage. Defaults to `${XDG_STATE_HOME:-$HOME/.local/state}/mmsmanager`. |
| `MMSMANAGER_SERVER_ROOT` | Local managed-game directory; defaults to `servers/` inside the data directory. Use a real writable directory, not a symlink or another installation's active data. |
| `MMSMANAGER_IMPORT_ROOTS` | Colon-separated local allowed import roots. By default this is the managed root. Do not allow arbitrary host directories. |
| `MMSMANAGER_API_PORT` / `MMSMANAGER_WEB_PORT` | API defaults to 4174; development browser origin defaults to port 5173. Ports must be integers from 1024 to 65535. Both development services use loopback. |
| `MMSMANAGER_SERVE_WEB` | Set to `true` for the API to serve the compiled WebUI. See [single-process startup](installation.md#build-and-run-locally). |
| `MMSMANAGER_WEB_ORIGIN` | Exact browser origin, without credentials, path or trailing slash. Non-loopback origins require HTTPS. |
| `MMSMANAGER_COOKIE_SECURE` | Set to `true` behind HTTPS. HTTPS origins require Secure cookies regardless; do not turn off protections to work around a proxy issue. |
| `MMSMANAGER_PANEL_MODE` | `controller` (default): control plane only; enroll a game node, even on the same machine. `legacy-local` is a temporary opt-in for existing local installs run from source, never accepted by the new controller-only artifact. See the [migration guide](node-migration.ru.md). |
| `MMSMANAGER_TIME_ZONE` | IANA display timezone; defaults to the system timezone or UTC. Use a named zone such as `Europe/Paris` rather than a fixed offset when DST matters. |

**Settings → Monitoring** controls sampling frequency. Do not confuse in-memory live readings with persisted historical aggregates. Changes to a user's language or appearance are personal preferences, not settings for sampling every server.

## Separate host configuration

The panel's data directory is private: keep its database, setup credential and snapshots out of Git and away from static HTTP routes. No two panel processes should share it. The game node has its **own** private state, credentials, managed games and archives. See the [node layout](../deploy/agent/README.md#layout-and-responsibilities); never point an agent's inventory at a real panel database.

For a reverse proxy, see [exact-origin and loopback configuration](../deploy/README.md). Preserve WebSocket upgrades for the runtime and file channels as described in the [agent guide](../apps/agent/README.md#install-on-a-trusted-node). For administrator-verified release metadata use the [three panel release settings](../apps/agent/README.md#install-or-update-without-building-on-the-node).
