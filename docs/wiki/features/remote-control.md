<!-- sources: docs/design/remote-control.md, docs/design/remote-kit-adoption.md, README.md#remote-control, package.json#contributes, src/commands/remote.ts, src/remote/remote-manager.ts, src/remote/settings.ts, src/remote/kit-options.ts, webview-ui/src/remote/, @sqowe/remote-protocol (../wingman-relay/packages/remote-protocol), ../wingman-relay/packages/loader/, docs/chats/wingman-relay-documentation-wording-changes-2026-11-30.md -->

# Remote Control

## What it is / when to use it

Remote Control lets you continue the Wingman session that is already open in VS Code from a
phone or another browser. The agent keeps running on your computer; the phone is a second
window onto the same conversation.

Use it when a long task is running and you step away. You can read the live transcript, send a
text prompt, stop the agent, and answer its questions and permission prompts — including a
request to allow a command to run on your computer. If the agent is waiting for an answer or
has finished, your phone can notify you.

Remote Control is **off by default**. It uses a small relay that you deploy and trust yourself;
there is no shared Wingman relay. The relay forwards encrypted messages and serves the phone's
page, called **Sqowe Remote**, while the extension delivers the phone's current chat through the
encrypted connection. One relay serves every computer you pair, and other Sqowe apps too, so one
phone can reach Wingman on more than one computer.

> A paired phone can read the conversation, send prompts, stop the agent, and answer questions
> and permission prompts. Only pair a phone you trust, and read each permission request before
> approving it.

## How to use it

### 1. Deploy and configure your relay

You need a relay with a stable HTTPS address and the relay token you chose when deploying it.
Follow the [Remote Control setup overview](../../../README.md#remote-control), which points to
the `wingman-relay` repository's `docs/self-hosting.md` guide for Cloudflare Workers and
Node/Docker deployment.

Then, in VS Code:

1. Open **User settings**, not Workspace settings. Remote Control settings apply to the whole
   application, so a project cannot enable it or redirect your relay.
2. Turn on `sqoweWingman.remote.enabled`. The Remote Control commands appear in the Command
   Palette and the Chat **`⋯`** menu only after this switch is on.
3. Set `sqoweWingman.remote.relayUrl` to your relay's `https://` address. Plain `http://` is
   accepted only for a relay running on this computer.
4. Run **Sqowe Wingman: Set Remote Relay Token…** and paste the token. It is kept in VS Code's
   secret storage, not in `settings.json`.
5. Run **Sqowe Wingman: Start Remote Control**. The status-bar item shows the connection state.
   Wingman opens an outbound connection; it does not open a port on your computer.

Starting Remote Control does **not** show a pairing code. Pairing is the next, separate step.
To have every VS Code window start it automatically, turn on
`sqoweWingman.remote.autoStart`.

<!-- derived:diagram source=package.json#contributes,src/commands/remote.ts -->
```mermaid
flowchart TD
  A["Deploy your own relay"] --> B["Enable Remote Control in User settings"]
  B --> C["Set the relay address and token"]
  C --> D["Start Remote Control"]
  D --> E["Pair a Phone"]
  E --> F["Approve the phone in VS Code"]
```
<!-- /derived -->

### 2. Pair your phone

Run **Sqowe Wingman: Pair a Phone**. Wingman opens the chat panel and shows a QR code and its
pairing link. The code expires after five minutes and accepts one pairing request. If it
expires, is used, or loses its relay connection, make a new one.

On the phone, scan the code or paste its link into the relay page, choose a recognizable device
name, and approve the phone in the VS Code dialog. The approval tells you exactly what the
paired phone will be able to do.

#### Android

Open the link in Chrome and complete pairing there. You can use the page in a browser tab or add
it to your Home Screen; Chrome and the installed app share their storage. Notifications work
from Chrome without installing the page.

#### iPhone or iPad

Use a normal, not private, Safari window on iOS/iPadOS 16.4 or later:

1. Open your relay's page in Safari.
2. Tap **Share → Add to Home Screen**.
3. Open the installed app from the Home Screen. It is called **Sqowe Remote**; an older relay
   names it **Wingman**.
4. Pair **from inside that app**, using its camera scanner or by pasting the pairing link.

A Home Screen app and Safari keep separate storage. Pairing in a Safari tab therefore does not
pair the installed app. On an iPhone, notifications are available only in the Home Screen app.

![Pairing a phone with a QR code](../assets/remote-control-pairing.png)
> ⚠️ TODO (human): capture the VS Code pairing card and the phone's pairing screen → `docs/wiki/assets/remote-control-pairing.png`

#### More than one computer

The same phone can be paired with Wingman on several computers that use the same relay. Run
**Pair a Phone** on each computer and pair the same phone — on an iPhone or iPad, from inside the
same Home Screen app. Pairing another computer keeps the ones already paired.

A phone paired with one computer opens straight into it. To pair the next one, open the
**Windows** list (**☰**), tap **Pair another computer** to go to the list of your computers, and
tap **Pair another computer** there. Once more than one is paired, the same entry is called
**Other computers**.

The phone tells them apart by name: each pairing carries the app's name and the computer's
network name, for example **Sqowe Wingman — MacBook**. With more than one computer paired, the
page opens on a list of them, with each computer's connection and the number of questions waiting
on it. A notification or a link that names a computer opens that computer directly.

This needs an up-to-date relay. An older relay keeps one computer per phone, and pairing a second
computer replaces the first.

### 3. Work from the phone

Open a VS Code window from the phone's **Windows** list. The conversation appears with live
assistant output and tool cards, and follows the phone's light/dark setting.

- Type a text prompt and send it. It appears in VS Code and runs in that window's current pi
  session.
- Press **Stop** while the agent is running to abort the turn in VS Code.
- Use **☰** to return to the window list. Each running VS Code window is a separate chat; a
  badge shows questions waiting in another window, or on another computer.
- With more than one computer paired, the window list also shows **Other computers** — the other
  computer's name, or how many there are, with a badge for the questions waiting on them. Tap it
  to go to the list of computers and open another one. With one computer paired, the same entry
  is **Pair another computer**.
- Copy text or open an agent's web link locally on the phone.

A prompt written on either surface appears on the other. If the phone is disconnected when you
send, the message is marked **Not sent** and nothing reaches VS Code. Reconnect and send it
again.

Very long tool output is shortened on the phone and marked as cut; VS Code keeps the full text.
An extremely long transcript may omit older messages on the phone, with a note saying how many.
The phone catches up when it reconnects, including output that finished while it was away.

![Remote Control chat on a phone](../assets/remote-control-chat.png)
> ⚠️ TODO (human): capture the phone chat with the window menu and composer visible → `docs/wiki/assets/remote-control-chat.png`

### 4. Answer questions and permission prompts

Every blocking question appears on the phone and in VS Code: choices, multiple choice, plain
text, confirmation, editor text, and permission prompts such as **Allow once / Deny**.

Answer or dismiss it on either surface. **The first answer wins.** The other surface withdraws
its card or native dialog and leaves a record of the answer. Dismissal counts as an answer, as
Escape does in VS Code. If you answer while disconnected, the phone keeps your selection and
reopens the card so you can send it after reconnecting.

### 5. Turn notifications on or off

Open the phone's **Windows** list and find **Notifications**, then tap **Turn on notifications**
and allow the browser's permission request. Notifications are one setting for this phone and
computer, shared by the computer's VS Code windows. With several computers paired, each one has
its own: turning them on for one computer does not turn them off for another. If notifications
were on before your relay was updated, the phone moves them over by itself the next time you open
that computer on it.

A notification names the VS Code window and says only **Needs an answer** or **Finished** —
never the command, question, or agent output. Wingman sends one only when:

- the relevant VS Code window is not focused; and
- no paired phone currently has the page on screen.

Questions always produce a notification when those conditions hold. Finished runs do too by
default; turn off `sqoweWingman.remote.notifyOnFinish` if you want question notifications only.
Tapping a notification opens its computer and VS Code window on the phone.

Use **Turn off notifications** in the same phone section to stop them. The phone shows them off
only after the computer confirms that it removed the subscription. If notifications are blocked,
allow them in the phone's browser or system settings.

![Remote Control window list and notification controls](../assets/remote-control-notifications.png)
> ⚠️ TODO (human): capture the phone's Windows list and Notifications section → `docs/wiki/assets/remote-control-notifications.png`

### Manage paired phones

Run **Sqowe Wingman: Manage Remote Devices**, or click the Remote Control status-bar item. The
list shows each phone's name, pairing time, last-seen time, current connection state, and
notification state. Select a phone and confirm **Revoke** to disconnect it and delete its key;
it must pair again before it can reconnect.

On the phone, **Windows → Forget this computer** removes that computer's pairing from the phone.
Use this when you no longer want the browser to connect. Other computers stay paired; the phone
then shows the list of them.

Turning `sqoweWingman.remote.enabled` off stops Remote Control in every open window but keeps
paired phones for later. At that moment Wingman can offer **Forget paired devices**, which
removes the device keys, push subscriptions and keys, and relay token from this computer.

### What stays in VS Code

The phone deliberately cannot:

- choose a model or thinking level;
- create, switch, resume, fork, or clone sessions;
- make project-trust decisions or choose workspace folders;
- open files, folders, or native diffs on the computer;
- attach images to prompts (the 📎 button on the phone is dimmed; tapping it says so); or
- start work while VS Code is closed.

Your computer must be awake and the VS Code window must remain open. If it sleeps or Remote
Control stops, the phone shows the window as offline and reconnects when it returns. Closing a
VS Code window removes only that window's chat; other running windows remain available.

Some mobile browsers suspend a background page's connection. The status-bar device count can
therefore return to zero while the phone is in the background and rise again when the page
becomes visible; this does not unpair the phone.

### Troubleshooting

| What you see | What to do |
| --- | --- |
| No Remote Control commands in the Command Palette or Chat `⋯` menu | Turn on `sqoweWingman.remote.enabled` in **User** settings first. |
| **Pair a Phone** is greyed out | Run **Start Remote Control** first; pairing needs a running connection. |
| Start succeeds but there is no QR code | Run **Sqowe Wingman: Pair a Phone**; Start only opens the connection. |
| The code expired, was used, or the relay connection dropped | Run **Pair a Phone** again and use the new code. |
| The phone says to update the relay | Update your self-hosted relay to a version your extension supports; the relay serves the phone's page. |
| Pairing a second computer replaced the first | Your relay serves the older page, which keeps one computer per phone. Update the relay, then pair the first computer again. |
| The Home Screen app is still called **Wingman** | It keeps the name it was installed with. Adding it to the Home Screen again shows **Sqowe Remote**; on an iPhone or iPad the new app has storage of its own, so pair it again from inside it. |
| The phone is online but no window appears | Run **Start Remote Control** in the VS Code window you want to open. |
| A prompt says **Not sent** | Wait for the phone to reconnect, then send it again. VS Code did not receive the first attempt. |
| An iPhone has no notification controls | Open the Home Screen app, allow notifications from a tap, and pair from inside that app. |
| Notifications do not arrive | Check phone permission and subscription state, leave the VS Code window unfocused, and make sure no phone has the page visible. Finished-run notices also require `notifyOnFinish`. |
| A newly installed VSIX does not show the feature | Run **Developer: Reload Window** so the open window uses the installed extension version. |
| Cloudflare's first deploy fails with error 10063 | Open **Workers & Pages** in the Cloudflare dashboard once to create the account's `workers.dev` subdomain, then deploy again. |

## Commands & settings

Remote Control commands are hidden from the Command Palette and Chat `⋯` menu while the master
switch is off. **Start Remote Control** is inactive while Remote Control is running in the window;
**Stop Remote Control** and **Pair a Phone** are inactive while it is not. After an error, Start
and Stop are both active: Start tries again, Stop clears the error. **Set Remote Relay Token…** and
**Manage Remote Devices** are always available.

| Command | How to run |
| --- | --- |
| Start Remote Control | Command Palette → **Sqowe Wingman: Start Remote Control**, or Chat `⋯` → **Start Remote Control** |
| Stop Remote Control | Command Palette → **Sqowe Wingman: Stop Remote Control**, or Chat `⋯` → **Stop Remote Control** |
| Set Remote Relay Token… | Command Palette → **Sqowe Wingman: Set Remote Relay Token…**, or Chat `⋯` → **Set Remote Relay Token…** |
| Pair a Phone | Command Palette → **Sqowe Wingman: Pair a Phone**, or Chat `⋯` → **Pair a Phone** |
| Manage Remote Devices | Command Palette → **Sqowe Wingman: Manage Remote Devices**, Chat `⋯` → **Manage Remote Devices**, or click the Remote Control status-bar item |

All five settings are application-scoped and belong in User settings.

| Setting | Default | What it does |
| --- | --- | --- |
| `sqoweWingman.remote.enabled` | `false` | Master switch. Off means no relay connection, remote commands, or status-bar item. Turning it off stops every window but keeps pairings unless you choose to forget them. |
| `sqoweWingman.remote.relayUrl` | `""` | Your relay's HTTPS address. HTTP is allowed only for a relay on this computer. |
| `sqoweWingman.remote.autoStart` | `false` | Start Remote Control whenever the extension activates in a window. The master switch must also be on. |
| `sqoweWingman.remote.toolOutputLimit` | `16384` | Maximum tool-output characters sent to a phone, from 1,024 to 262,144. Cuts are marked; VS Code retains full output. |
| `sqoweWingman.remote.notifyOnFinish` | `true` | Also notify subscribed phones when a run finishes. Question notifications are not controlled by this setting. |

For dialog behavior in VS Code, see [Questions and dialogs](dialogs.md).

---
[← All docs](../index.md)
