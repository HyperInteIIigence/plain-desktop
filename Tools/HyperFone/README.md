# HyperFone — PlainApp scrcpy engine (experimental)

This branch adds a **reversible** scrcpy protocol source to PlainApp's Screen Mirror view. Existing PlainApp native rendering remains the default.

## Host and device

- Target: MetaVerse KDE/X11, user god, Samsung Galaxy A16 at 10.1.1.104:5555.
- scrcpy protocol/server: Genymobile **5.0.1**, using the existing installed server binary.
- Bridge: Tools/HyperFone/bridge.mjs, Node.js built-ins only.
- Android side: official scrcpy server is pushed using **already-authorized ADB**. No phone APK reinstall, TPM reset or router NAT.

## Modes available in the new PlainApp panel

- **Portrait:** Lock the actual Android display to portrait.
- **Landscape:** Lock Android's real display to landscape (not rotated portrait pixels).
- **1920 × 1080 desktop:** Create a separate scrcpy virtual display, when supported by Android.
- **Auto-rotate:** Enable Android automatic rotation.
- **Fullscreen:** Use the full browser viewport while preserving the decoded image aspect ratio.

H.264 scrcpy video packets are translated into PlainApp's existing 14-byte VideoPacket format and decoded using the existing WebCodecs VideoPipeline. Touch, navigation, typing, scroll and keycode handling use the scrcpy binary control socket. Audio has not yet been integrated.

## Starting on MetaVerse

Run the Node bridge with:

    node Tools/HyperFone/bridge.mjs

By default it binds **only** 127.0.0.1:8783, and creates a 256-bit random token in ~/.config/HyperFone/access-token (0600). Enter this token in the experimental PlainApp panel. Never paste it into GitHub, a screenshot, a public URL or server logs.

Configurable environment: HYPERFONE_DEVICE, HYPERFONE_SERVER, HYPERFONE_ADB, HYPERFONE_PORT, HYPERFONE_BIND, HYPERFONE_ADB_PORT, HYPERFONE_TOKEN_FILE, HYPERFONE_ORIGINS.

The browser defaults to the HTTPS same-origin WebSocket /__hyperfone/ws for the production site. For local development over HTTP it selects ws://127.0.0.1:8783/ws. It can be overridden per browser session through sessionStorage.hyperfone_bridge_url.

## Production security boundary

**Do not publish the Node listener directly to the LAN or Internet.** The existing production gateway routes PlainApp requests to the authenticated Android phone server. The scrcpy browser view needs a **separately authenticated and TLS-protected** route that forwards /__hyperfone/ws to the localhost-only bridge through an approved internal connection. Do not expose unencrypted WebSocket controls or loosen existing Cloudflare/NetBird/Nginx authorization gates.

The bridge independently authenticates every browser WebSocket with a random bearer token and checks Origin before accepting an upgrade. Keep both checks. Until the trusted gateway route is operational, the new PlainApp source is a staged experiment, not a live replacement.

No live APK, Nginx UI vhost, OpenRC service, security gate or production web endpoint is modified by this branch.

## Lifecycle and rollback

Stopping the bridge closes only the scrcpy server and ADB tunnel owned by this bridge, and restores Android's prior rotation setting on a graceful stop. The PlainApp native tab is an immediate browser-level rollback.

## Licensing

Genymobile scrcpy is **Apache 2.0**. This experimental adapter is original PlainApp code, not a copy of GPL-licensed ws-scrcpy-web.

## Physical acceptance

1. A16 remains authorized via ADB.
2. Bridge starts and delivers H.264 config and moving frames to the browser.
3. Touch/navigation control reaches the actual A16.
4. Portrait and Landscape switch the Android layout.
5. Virtual 1920 × 1080 display works if supported.
6. PlainApp native remains functional.
