<!-- sources: package.json#contributes.commands, contributes.keybindings, contributes.menus -->

# Commands

Every user-facing command Sqowe Wingman contributes. All appear in the Command Palette under
the "Sqowe Wingman" category unless noted. Some are also available from the Chat view toolbar
and `⋯` menu, or from the Sessions tree.

| Command | Title | How to run |
| --- | --- | --- |
| `sqoweWingman.newSession` | New Session | Command Palette, Chat toolbar. Keybinding `Cmd+Alt+N` / `Ctrl+Alt+N` when the Chat view is focused |
| `sqoweWingman.focusChat` | Focus Chat | Command Palette |
| `sqoweWingman.switchSession` | Switch Session | Command Palette; inline action on a session in the Sessions tree |
| `sqoweWingman.refreshSessions` | Refresh Sessions | Sessions view title |
| `sqoweWingman.setModel` | Set Model | Command Palette, Chat toolbar |
| `sqoweWingman.cycleModel` | Cycle Model | Command Palette |
| `sqoweWingman.compactSession` | Compact Session | Command Palette, Chat `⋯` menu |
| `sqoweWingman.forkSession` | Fork Session | Command Palette, Chat `⋯` menu |
| `sqoweWingman.cloneSession` | Clone Session | Command Palette, Chat `⋯` menu |
| `sqoweWingman.exportHtml` | Export Session as HTML | Command Palette, Chat `⋯` menu |
| `sqoweWingman.setThinkingLevel` | Set Thinking Level | Command Palette, Chat toolbar |
| `sqoweWingman.cycleThinkingLevel` | Cycle Thinking Level | Command Palette |
| `sqoweWingman.showStats` | Show Session Stats | Command Palette; click the status bar item |
| `sqoweWingman.selectFolder` | Select Workspace Folder | Command Palette; Chat `⋯` menu (shown when the workspace has more than one folder) |
| `sqoweWingman.trustProject` | Trust Project (.pi/ Resources) | Command Palette |
| `sqoweWingman.renameSession` | Rename Session… | Right-click a session in the Sessions tree (hidden from the Command Palette) |
| `sqoweWingman.reloadAgent` | Reload pi Agent… | Command Palette, Chat `⋯` menu |
| `sqoweWingman.remoteStart` | Start Remote Control | Command Palette, Chat `⋯` menu; shown when `sqoweWingman.remote.enabled` is on; inactive while Remote Control is running |
| `sqoweWingman.remoteStop` | Stop Remote Control | Command Palette, Chat `⋯` menu; shown when `sqoweWingman.remote.enabled` is on; inactive while Remote Control is not running |
| `sqoweWingman.remoteSetToken` | Set Remote Relay Token… | Command Palette, Chat `⋯` menu; shown when `sqoweWingman.remote.enabled` is on |
| `sqoweWingman.remotePair` | Pair a Phone | Command Palette, Chat `⋯` menu; shown when `sqoweWingman.remote.enabled` is on; inactive while Remote Control is not running |
| `sqoweWingman.remoteDevices` | Manage Remote Devices | Command Palette, Chat `⋯` menu, or the Remote Control status-bar item; shown when `sqoweWingman.remote.enabled` is on |

See [Remote Control](../features/remote-control.md) for setup, pairing, phone use, and notifications.

## Keybindings

| Keybinding | Command | When |
| --- | --- | --- |
| `Cmd+Alt+N` (mac) / `Ctrl+Alt+N` | New Session | Chat view focused |

---
[← All docs](../index.md)
