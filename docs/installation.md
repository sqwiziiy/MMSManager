# Install the panel

## Choose a layout

**One host:** run the controller and an enrolled game node as separate services with distinct identities and private state. The browser talks to the panel, not to the supervisor. Co-location is not a special Local Provider.

**Several hosts:** install the same panel on the control machine. On each external game host, configure the [separate signed agent installation](../deploy/agent/README.md). Java, game processes, worlds and server backups stay on the selected game host. The remote node must reach the panel's authenticated HTTPS/WSS endpoint; it does not accept a management connection from the panel. If there are no independently trusted signed packages for your target, use the [manual reviewed-source deployment](../apps/agent/README.md#install-on-a-trusted-node), or wait for signed artifacts. Do not invent a release URL or trust a test signing key.

## Requirements and source

- Use an unprivileged user on Linux and a private writable state directory. The workspace declares Node.js ≥22.14 and pnpm ≥10.26; Node 24.24.0 and pnpm 11.25.0 were used for the cloud package build. Debian 13 x86-64 with systemd is the native acceptance reference for the accepted candidate. Native SQLite and image dependencies must be installable on your platform. For both packaged services, see the stricter operator requirements in their own deployment guides.
- Java is needed on the machine **running the game**, not on a panel that exclusively manages remote nodes. For world trash and restore, check the [Linux filesystem and Python requirements](backup-recovery.md#world-trash).
- Start in a trusted, reviewed checkout containing the features you want. The version string alone does not distinguish an unreleased candidate from a tag. For a supplied QA bundle, follow its own restoration instructions and compare its separately supplied SHA-256 and expected Git tree before building. A checksum alone does not authenticate its publisher.
- For the maintained Linux service, follow the stricter [panel package and host requirements](../deploy/panel/README.md#requirements). Do not use the game-node installer to install the panel.

## Install as a Linux service

[Build a package and install the panel](../deploy/panel/README.md) on the control machine. Packaging uses an unprivileged build account with the frozen source lockfile. Installation uses the reviewed operator tool and local artifact; it does not fetch packages or build a project as root. No public binary release is assumed.

Open the configured origin locally (`http://127.0.0.1:4174/setup` by default), read the [one-time setup key](../deploy/panel/README.md#first-setup) privately on that host and create the first administrator. Enroll one node, verify it is Online, then import or create a **disposable** node game to check Java, storage and backups. If you have local games from alpha.3, follow the [offline migration guide](node-migration.ru.md) first. Do not share an existing live installation's SQLite or game directories with the new service.

## Build and run locally

Run from the root of the source tree:

```sh
pnpm install --frozen-lockfile
pnpm build
MMSMANAGER_SERVE_WEB=true MMSMANAGER_WEB_ORIGIN=http://127.0.0.1:4174 pnpm --filter @minepanel/api start
```

Open **http://127.0.0.1:4174**. This command serves the compiled WebUI and API from the same **loopback** origin. Do not omit the origin override here: the default browser origin is the development server on port 5173. Keep the checkout, production dependencies, build output and API migrations in place; copying just the WebUI or a lone JS file is not a panel installation.

On a fresh data directory the terminal reports the **path**, not the contents, of the setup key. Read that file locally as the service user; open `/setup` in the panel. The key is one-use and valid for 30 minutes. Create your administrator, then [set up a first server](getting-started.md). Stopping the foreground controller with Ctrl+C disconnects the UI/API, not the independent node's Minecraft processes. Stop disposable games separately when the trial is finished.

### Recover the setup-file location (manual/source install)

Use the actual startup message on the panel host (for a manual systemd unit, look at that unit’s journal). If it has rotated, the following read-only diagnostic uses the same path resolver as the API. Run it from the **reviewed build root** with the **same service account, working-directory semantics and environment** as the panel. Use the actual absolute `MMSMANAGER_DATA_DIR` if one was configured; another user's defaults may point somewhere else.

```sh
node --input-type=module -e "import {getDataDirectory} from './apps/api/dist/config.js'; import {join} from 'node:path'; console.log(join(getDataDirectory(), 'bootstrap-token'))"
```

This prints the expected file **path**, not its contents, and does not create or reset a credential. If setup is already complete the file normally no longer exists.

## Development or a service

For authoring the app, `pnpm dev` (after frozen install) runs the separate Vite WebUI at **http://127.0.0.1:5173** and API on port **4174**. Do not expose the development server. To isolate a trial from an existing installation, use a different private `MMSMANAGER_DATA_DIR`, distinct ports and disposable games; never point the trial at an existing service's SQLite or game directories.

For operator-managed HTTPS, see the [reverse proxy guide](../deploy/README.md). Configure the exact external HTTPS origin before enrolling a remote node. Test the proxy, certificates and WebSocket upgrades from the intended client networks.
