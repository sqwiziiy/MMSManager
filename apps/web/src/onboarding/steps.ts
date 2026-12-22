import type { Tour } from './progress'
export type Step = { targets: string[]; title: string; hint: string; route?: string }
const plans: Record<Tour, Step[]> = {
  "welcome": [
    {
      "targets": [
        "page-dashboard"
      ],
      "title": "Your dashboard",
      "hint": "See which servers are running and how the host is doing. Missing readings are not zeroes.",
      "route": "/"
    },
    {
      "targets": [
        "mobile-menu",
        "sidebar-toggle"
      ],
      "title": "Find your way",
      "hint": "Use navigation to switch sections. On a small screen, the menu button opens the sidebar.",
      "route": "/"
    },
    {
      "targets": [
        "page-servers"
      ],
      "title": "Your servers",
      "hint": "Open a server to see its workspace. Your account determines which servers appear here.",
      "route": "/servers"
    },
    {
      "targets": [
        "page-nodes"
      ],
      "title": "Connected machines",
      "hint": "Nodes represent machines connected by an agent. The local machine does not need an agent.",
      "route": "/nodes"
    },
    {
      "targets": [
        "page-backups"
      ],
      "title": "Snapshot inventory",
      "hint": "Browse existing snapshots here. Viewing this list does not create or restore a backup.",
      "route": "/backups"
    },
    {
      "targets": [
        "page-settings"
      ],
      "title": "Make it yours",
      "hint": "Choose your language and appearance here. Guided tours lets you replay a tour later.",
      "route": "/settings"
    }
  ],
  "wizard": [
    {
      "targets": [
        "wizard-details"
      ],
      "title": "A dedicated server folder",
      "hint": "Choose a name and a new folder. This guide will not fill fields or start the installation."
    },
    {
      "targets": [
        "wizard-target"
      ],
      "title": "Choose the machine",
      "hint": "Keep the server local or select an available agent. Game files stay on the selected machine."
    },
    {
      "targets": [
        "wizard-software"
      ],
      "title": "Software and version",
      "hint": "The Software step lets you choose an official Minecraft core or loader and a compatible release."
    },
    {
      "targets": [
        "wizard-resources"
      ],
      "title": "Java and memory",
      "hint": "The Resources step shows Java requirements, minimum and maximum RAM, and the game port."
    },
    {
      "targets": [
        "wizard-review"
      ],
      "title": "Review before installation",
      "hint": "Check the destination, software and launch settings before you decide whether to install."
    }
  ],
  "workspace": [
    {
      "targets": [
        "server-status"
      ],
      "title": "Server identity and status",
      "hint": "Check the selected instance and its observed state before taking action."
    },
    {
      "targets": [
        "server-process"
      ],
      "title": "Process controls",
      "hint": "Available controls act on this game process. The guide never starts, stops or restarts it."
    },
    {
      "targets": [
        "tab-overview"
      ],
      "title": "Live measurements",
      "hint": "Overview shows available metrics. A disconnected node cannot report current measurements."
    },
    {
      "targets": [
        "tab-console"
      ],
      "title": "Console access",
      "hint": "Follow live output here. Reading output and sending commands are separate permissions."
    },
    {
      "targets": [
        "tab-logs"
      ],
      "title": "Process history",
      "hint": "Open Logs to inspect recorded output without sending commands."
    },
    {
      "targets": [
        "tab-files"
      ],
      "title": "Server files",
      "hint": "The file browser is scoped to this server and your permissions."
    },
    {
      "targets": [
        "tab-properties"
      ],
      "title": "Server settings",
      "hint": "Properties contains settings for this instance. Reviewing this tour does not save edits."
    }
  ],
  "worlds": [
    {
      "targets": [
        "world-folders",
        "backup-overview",
        "backup-private"
      ],
      "title": "Worlds and snapshots",
      "hint": "Worlds contain game data; backups are separate snapshots. Check the server and date before choosing an archive."
    },
    {
      "targets": [
        "world-trash"
      ],
      "title": "World trash",
      "hint": "Moving a world to trash creates a safety backup. Restore never silently overwrites another world."
    },
    {
      "targets": [
        "backup-history",
        "global-snapshots"
      ],
      "title": "Verify the archive",
      "hint": "A saved checksum helps verify snapshot integrity. Use the server’s Backups tab to inspect available actions."
    },
    {
      "targets": [
        "world-warning",
        "backup-restore",
        "backup-admin-warning"
      ],
      "title": "Before changing game data",
      "hint": "A restore can replace live data. Stop the server, check the safety backup and review the confirmation. Permanent deletion is separate."
    }
  ],
  "nodes": [
    {
      "targets": [
        "node-enroll"
      ],
      "title": "Pair a game host",
      "hint": "Registration creates a time-limited, single-use ticket. Never share it in chat or paste it into a URL."
    },
    {
      "targets": [
        "node-setup"
      ],
      "title": "Install on the node",
      "hint": "Open the setup wizard for host-side instructions. The agent connects out to the panel over verified TLS."
    },
    {
      "targets": [
        "node-status",
        "node-empty"
      ],
      "title": "Connection state",
      "hint": "Online nodes report live state. An offline node is not evidence that its Minecraft servers have stopped."
    }
  ],
  "users": [
    {
      "targets": [
        "user-directory"
      ],
      "title": "Workspace accounts",
      "hint": "Administrators manage the workspace. Members see only the server resources they have been granted."
    },
    {
      "targets": [
        "user-grants",
        "user-account-heading"
      ],
      "title": "Grant only what is needed",
      "hint": "Review grants in the server’s Access tab. Remote grants apply to one node and one server; console commands and JAR changes are powerful privileges."
    },
    {
      "targets": [
        "user-audit"
      ],
      "title": "Review account changes",
      "hint": "Account changes are audited. This guide does not create users or change their access."
    }
  ]
}
export function stepsFor(tour: Tour, admin: boolean) { return plans[tour].filter(s => admin || (s.route !== '/nodes' && s.route !== '/backups')) }
