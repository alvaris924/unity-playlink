# PlayLink

Play your Unity Editor's Game View from a phone browser. Start a playtest in Unity, copy one private link and tap it on your phone. With Tailscale connected on both devices, the phone can use mobile data.

PlayLink runs in the Editor. The game still runs on your computer. The browser receives Game View images, can optionally play game sound, and can send touches to a virtual Unity touchscreen. It has no desktop, keyboard, filesystem, shell or Editor command interface. You can also run a view-only session.

## Install

- Use Unity 6 or later with Git installed and Node.js 22 or later available to the Editor. The relay includes its WebSocket dependency.
- For phone access, connect the computer and an iOS or Android device to the same Tailscale account. The Editor must be able to run the Tailscale CLI.
- In [Unity Package Manager](https://docs.unity3d.com/6000.0/Documentation/Manual/upm-ui-giturl.html), choose **+ → Install package from git URL** and paste the following URL for v0.2.0.

```text
https://github.com/alvaris924/unity-playlink.git#v0.2.0
```

For local development, clone the repository and choose **Install package from disk** with the root `package.json`.

For touch, enable **Input System Package (New)** or **Both** under **Player → Active Input Handling**. Use actions bound to a touchscreen and an Input System UI Input Module for uGUI. A game that only reads the legacy Input Manager or requires a paired controller may need its own bindings.

## Run a playtest

1. Choose a safe test scene and account. PlayLink uses the project's normal Play Mode startup and backend. Hide debug menus or private overlays before sharing.
2. In Edit Mode open **Tools → PlayLink**. Choose a connection, touch or **View only**, and the game readiness option. Enable **Allow game sound** only if the viewer should hear the game.
3. Click **Start playtest**. Keep the Game tab visible and unpaused. Check the displayed permissions for the running session. **Copy private link** appears only after the readiness check and a fresh frame. If the relay and Editor disagree on access, end the session and start again.
4. Send the complete link privately and open it in a browser. If game sound is available, tap the speaker to listen. Tap again to mute.
5. Use **End playtest** in the Editor or the touch-enabled browser controls when done. This stops the Play Mode session started by PlayLink. Closing the tab allows a short reconnection window.

| Connection | Reach |
| --- | --- |
| Tailscale | Default. HTTP over the computer's private Tailscale IPv4 address on TCP 4817. The phone must be among the same-account iOS or Android peers seen at startup. |
| Tailscale Serve (HTTPS) | Uses a temporary foreground Serve route on port 8443. Requires MagicDNS, HTTPS certificates, a free port and permission to use Serve. |
| This computer only | Binds to a random loopback port. Open the link on this computer. Useful for testing without Tailscale. |

Keep the host awake. Check the Tailscale connection, device access rules and firewall if the phone cannot connect. Do not forward ports on your router or enable Funnel. If Unity cannot find Node.js, expand **Node.js executable** in the PlayLink window and choose the installed binary. Restart Unity after changing its PATH.

## When to share the link

| Game readiness | Use it when |
| --- | --- |
| Automatic | The game starts directly in a playable scene. PlayLink waits for a loaded scene with an active camera or canvas, two stable seconds and at least eight advancing frames. A loading screen can meet these conditions. |
| Active game object | The game shows a menu or HUD when it becomes playable. Enter the name or hierarchy path of an object that only becomes active at that point. The path stays in Unity. |
| Explicit signal | A login, loading screen or tutorial makes scene timing unreliable. Have an Editor integration call `MarkGameReady()`, or click **Game is ready now** after inspecting Game View. |

## Picture and sound

The relay tracks the time to display each JPEG and acknowledge it. Three slow frames in a row lower the target by one level. It takes 48 consecutive fast frames to step back up. Each viewer starts at the highest level. The Editor window shows the current targets.

| Video target | Long edge limit | JPEG quality |
| --- | --- | --- |
| 24 fps | 960 px | 70 |
| 18 fps | 720 px | 60 |
| 12 fps | 540 px | 50 |

Sound is optional in both touch and view-only mode. The host must permit it before starting. The viewer must enable it after connecting. PlayLink uses the active Unity AudioListener and Web Audio, with 16 kHz mono PCM in 20 ms packets. Sound adds about 256 kbit/s before transport overhead. Silence is expected if no listener is active or the browser lacks Web Audio. The stream includes anything routed through the game's listener. PlayLink does not open the system microphone or capture desktop sound.

## Privacy and limits

- Treat the complete invitation as a temporary credential. The player removes the private fragment from the address bar and keeps the key in page memory. Reopen the full link after a reload. Avoid sharing it in public chats, screenshots, logs and tickets.
- On losing focus, hiding or freezing, the page clears the game canvas, releases touches, mutes sound and disconnects. When you return it waits for a fresh frame and another tap to enable sound. Browser and OS lifecycle timing varies. An OS app-switcher snapshot can be taken before the page gets notified.
- One viewer can connect at a time. A session has three minutes to produce a frame, ten minutes to join after readiness, five minutes to reconnect and a one-hour maximum from readiness.
- Only the Game View is captured. Anything visible there, including account details or debug UI, can be read by the viewer. In touch mode, the viewer can trigger any game action reachable by touch. A view-only browser can leave, but only the host can end that session.
- On first touch, PlayLink temporarily routes Unity Input System devices to Game View even when the Editor loses focus. This can also affect local input in the running game. The previous settings return when the viewer disconnects, the Editor pauses or the session ends. View-only sessions leave the input settings alone.
- The relay runs locally. Temporary session files, including credentials, are written under `Library/PlayLink` in the host project. Keep that directory private and excluded from version control. Shutdown removes credentials before waiting for network cleanup. A later launch checks for stale files after a crash. If the computer lost power or files are locked, check for orphaned relays and leftover files.
- Use a device build for native performance, haptics and platform integration checks.

## Editor integration

An Editor-only assembly can reference `PlayLink.Editor`. Use `PlayLink.PlayLinkSession.Start("direct", viewOnly: false)` from idle Edit Mode. The other transport names are `"https"` and `"local"`. Check `Active`, `Status` and `Ready` across the Play Mode domain reload. Read `Invitation` only when ready and pass it directly to the intended private destination. Call `End()` to finish.

For a project with its own readiness signal and game sound, make the calls below at the indicated times. The simpler `Start` API keeps sound off and uses automatic readiness.

```csharp
// From an Editor tool in Edit Mode
PlayLink.PlayLinkSession.StartConfigured("direct", viewOnly: false,
    gameAudio: true, requireSignal: true);

// Later, from the project's Editor integration once gameplay is available
PlayLink.PlayLinkSession.MarkGameReady();
```

Alternatively pass `readyObject: "YourGameplayHUD"` instead of `requireSignal: true` to use the active object option.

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
