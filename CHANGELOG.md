# Changelog

## 0.3.1

- Compile on Unity 6000.6, where the implicit int-to-SceneHandle conversion is obsolete: track the last scene as a Scene instead of its raw handle.

## 0.3.0

- Add host-approved screenshots, opt-in 30-second replay and manual MP4 recording for touch sessions. Video needs a local FFmpeg installation.
- Include game sound and visible touch markers on request. Keep optional browser voice memos separate and local.
- Preview a capture, download it on the viewer or save a copy on the host. Clear unsaved captures on disconnect.
- Create a JPEG bug report for ChatGPT or Claude from selected images, timestamps, frame rates and a checked note. Mask private areas and approve the exact image before using the device share sheet or saving the report.
- Verify capture permissions against the active session before revealing a link.

## 0.2.0

- Keep virtual touch input working when the host Editor is unfocused. Restore local input routing on disconnect.
- Verify live access, transport and sound permissions before showing an invitation.
- Wait for a stable scene, an active object or an explicit ready signal.
- Adapt JPEG quality, resolution and frame rate to displayed frame acknowledgements.
- Add optional game sound with separate host permission and viewer controls.
- Clear the browser stream on backgrounding. Keep the invitation in memory only.
- Remove temporary credentials even when network shutdown fails and check for stale sessions at startup.

## 0.1.0

- Start and end a browser playtest from the Unity Editor.
- Share one private invitation when the first Game View frame arrives.
- Connect over Tailscale, optional private HTTPS with Tailscale Serve, or loopback for local preview.
- Send up to ten simultaneous touches to a virtual Unity Input System device or choose view-only mode.
- Expose session state to project-specific Editor tools without bundling any game, account or backend configuration.
