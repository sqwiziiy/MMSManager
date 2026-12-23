# Your first server

1. **Sign in.** Use the [local setup key](installation.md#build-and-run-locally) to create the first administrator. Members use the account created for them and complete any required password change before entering the panel.
2. **Take a look around.** The first-login welcome offers a tour or a skip. The guide points to actual controls and explains them; moving to the next step does not create, start, modify or delete a server. Use Back/Next, Escape, or Skip. Contextual tours cover the creation wizard, workspace, worlds/backups, nodes and permissions when those controls are available. Reopen or reset a tour under **Settings → Guided tours**. If a target is missing, for example on an older node, it isn't a feature the tour can unlock.
3. **Choose a location.** In **Servers**, start creating a disposable server. Choose an enrolled, Online node. With no nodes yet, an administrator must [enroll the first one](../deploy/agent/README.md#install--enroll). A node on the same physical machine still has a separate identity and storage. The selected host supplies the Java runtime, free space and RAM.
4. **Review the plan before creating.** Choose the server software and a compatible game/loader version. Review Java, RAM, game port, software trust and Minecraft's EULA; only accept if you agree. Start with a new test world. A folder import is read-only; it is not permission to move or erase an existing installation.
5. **Observe before changing.** Open the server workspace and check the recorded state and configuration. Start a managed game deliberately. New CPU readings need more than one sample; an offline node does not prove a game stopped. A saved change to the launch profile does not restart a running game.
6. **Protect the world.** Stop your test server and try [create, verify and restore a backup](backup-recovery.md). Use **Access** to delegate only the operations a Member actually needs on that specific server. Viewing a server does not imply permission to send console commands.

Tour progress is versioned per account in this browser (local storage). It is not synced to other devices. Reloading pauses a running tour; choose **Resume tour** to continue. Clearing site data removes local progress. If browser storage is unavailable, progress lasts only for the current page session.

A game port, panel API port and browser origin are different settings. Changing the panel's HTTP port does not publish Minecraft. The WebUI has English and Russian text, themes and accent preferences; available tabs and controls depend on account, registration and live node capabilities.

## The guide on desktop and mobile

These captures show the running panel with an isolated account. The outline identifies the control being explained. On mobile, use the same buttons without opening the sidebar first.

![English desktop guide highlighting the Dashboard heading](screenshots/dashboard-guide.png)

<img src="screenshots/mobile-guide.png" alt="Russian tour in the light theme on a phone" width="300">
