# PlayLink

Play your Unity Editor's Game View from a phone browser. Start a playtest in Unity, copy one private link and tap it on your phone. With Tailscale connected on both devices, the phone can use mobile data.

PlayLink runs in the Editor. The game still runs on your computer. The browser receives Game View images and can send touches to a virtual Unity touchscreen. It has no desktop, keyboard, filesystem, shell or Editor command interface. You can also run a view-only session.

## Install

- Use Unity 6 or later with Git installed and Node.js 22 or later available to the Editor. The relay includes its WebSocket dependency.
- For phone access, connect the computer and an iOS or Android device to the same Tailscale account. The Editor must be able to run the Tailscale CLI.
- In [Unity Package Manager](https://docs.unity3d.com/6000.0/Documentation/Manual/upm-ui-giturl.html), choose **+ → Install package from git URL** and paste the following URL.

```text
https://github.com/alvaris924/unity-playlink.git#v0.1.0
```

For local development, clone the repository and choose **Install package from disk** with the root `package.json`.

For touch, enable **Input System Package (New)** or **Both** under **Player → Active Input Handling**. Use actions bound to a touchscreen and an Input System UI Input Module for uGUI. A game that only reads the legacy Input Manager or requires a paired controller may need its own bindings.

## Run a playtest

1. Choose a safe test scene and account. PlayLink uses the project's normal Play Mode startup and backend. Hide debug menus or private overlays before sharing.
2. In Edit Mode open **Tools → PlayLink**. Select a connection and optionally **View only**.
3. Click **Start playtest**. Keep the Game tab visible and unpaused. **Copy private link** appears after Unity sends its first frame. Allow the game itself time to finish loading.
4. Send the complete link privately and open it in a browser. The phone needs no QR code or game install.
5. Use **End playtest** in the Editor or the touch-enabled browser controls when done. This stops the Play Mode session started by PlayLink. Closing the tab allows a short reconnection window.

| Connection | Reach |
| --- | --- |
| Tailscale | Default. HTTP over the computer's private Tailscale IPv4 address on TCP 4817. The phone must be among the same-account iOS or Android peers seen at startup. |
| Tailscale Serve (HTTPS) | Uses a temporary foreground Serve route on port 8443. Requires MagicDNS, HTTPS certificates, a free port and permission to use Serve. |
| This computer only | Binds to a random loopback port. Open the link on this computer. Useful for testing without Tailscale. |

Keep the host awake. Check the Tailscale connection, device access rules and firewall if the phone cannot connect. Do not forward ports on your router or enable Funnel. If Unity cannot find Node.js, expand **Node.js executable** in the PlayLink window and choose the installed binary. Restart Unity after changing its PATH.

## Privacy and limits

- Treat the complete invitation as a temporary credential. The browser moves its fragment into the tab's history state for reconnects. Avoid sharing it in public chats, screenshots, logs and tickets.
- One viewer can connect at a time. A session has three minutes to produce a frame, ten minutes to join after readiness, five minutes to reconnect and a one-hour maximum from readiness.
- Only the Game View is captured. Anything visible there, including account details or debug UI, can be read by the viewer. In touch mode, the viewer can trigger any game action reachable by touch. A view-only browser can leave, but only the host can end that session.
- The relay runs locally. Temporary session files, including credentials, are written under `Library/PlayLink` in the host project. Keep that directory private and excluded from version control. Normal shutdown removes the credentials. After a hard crash, close any orphaned relay before clearing stale session files.
- The stream targets 24 frames per second at up to 960 pixels on the longer side. There is no audio or native phone build. Use a device build for performance, haptics and platform integration checks.

## Editor integration

An Editor-only assembly can reference `PlayLink.Editor`. Use `PlayLink.PlayLinkSession.Start("direct", viewOnly: false)` from idle Edit Mode. The other transport names are `"https"` and `"local"`. Check `Active`, `Status` and `Ready` across the Play Mode domain reload. Read `Invitation` only when ready and pass it directly to the intended private destination. Call `End()` to finish.

For automation, run these commands from the Unity project root, replacing the path with the installed package location. The Editor starts the relay. Only the second command prints the invitation.

```sh
node "/path/to/PlayLink/Relay~/playlink.mjs" status
node "/path/to/PlayLink/Relay~/playlink.mjs" link
node "/path/to/PlayLink/Relay~/playlink.mjs" stop
```

## Tests

From the package root run `node --test "Tests~/*.test.mjs"`. These use simulated browser and Tailscale state plus loopback sockets. For a manual check, start **This computer only**, confirm a visible game button responds to a tap, end from the browser, then repeat in **View only** and check that the button stays unchanged. End that session in the Editor.

## License

No reuse license is granted for the original PlayLink code at this time. See [Third-party notices](Third%20Party%20Notices.md) for the bundled WebSocket library.
