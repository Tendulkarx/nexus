# nexus-display-host

Native macOS addon that embeds a live RDP session as a child `NSView`
composited directly inside Nexus's Electron window — not a web canvas, not a
separate window.

**Status: build- and connect-verified, including live resize.** Verified
end-to-end against a real xrdp server and a real Windows host: TLS/NLA
negotiation, license exchange, GDI framebuffer init, live frame delivery, and
clean teardown all confirmed working, plus live desktop-resize via the
"disp" (MS-RDPEDISP) dynamic virtual channel — verified against the Windows
host specifically (xrdp registers the channel listener but has never been
observed to actually open it, so the pane says the session can't be resized;
that's the server's call, not a bug here). Real follow-up work remains (see
"Known gaps" below) — this means basic connectivity and live resize work,
not that the backend is feature-complete.

VNC support was removed. It worked (verified against macOS's own Screen
Sharing server), but its only library (`libvncclient`, via Homebrew's
`libvncserver`) is GPL-2.0-or-later with no drop-in permissively-licensed C
alternative, and RDP now covers the actual need — see "Dependency licensing"
below for why that mattered enough to drop it rather than ship it anyway.

## Dependency licensing — read before touching `binding.gyp`

FreeRDP itself is Apache-2.0, but **Homebrew's `freerdp` formula links
against FFmpeg, and that FFmpeg build is GPL-3.0-or-later** (it's compiled
with libx264/libx265). Bundling that combination into a distributed binary
would carry GPL copyleft obligations for the whole app. This addon therefore
does NOT use Homebrew's freerdp — it builds FreeRDP from source with FFmpeg
(and Opus, whose pkg-config include wiring is broken on this FreeRDP release
anyway, and which we don't need without audio redirection) disabled, via
`scripts/build-freerdp.sh`, installing into `vendor/freerdp/` (gitignored,
regenerated per machine). The resulting dependency set is fully permissive:
FreeRDP/WinPR (Apache-2.0), OpenSSL (Apache-2.0), and system
frameworks/zlib. `npm run build` calls this automatically the first time
(`scripts/ensure-freerdp.sh` skips it on subsequent builds); run
`npm run build:freerdp` to force a rebuild.

**Do not switch `binding.gyp` back to `pkg-config --cflags/--libs freerdp3
winpr3` (Homebrew's build)** without re-checking this — that's exactly the
GPL-tainted FFmpeg path this setup avoids.

## Prerequisites (macOS only)

```
xcode-select --install                    # Xcode Command Line Tools, for node-gyp/clang
brew install cmake ninja pkg-config       # build tools for vendoring FreeRDP from source
brew install openssl@3 uriparser jansson  # FreeRDP's own (permissively-licensed) dependencies
```

This addon doesn't depend on any Homebrew RDP/VNC package directly — see
"Dependency licensing" above. `npm run build` builds a vendored FreeRDP copy
from source automatically.

## Building

From the Nexus repo root:

```
npm run build:native
```

This runs `npm install && npm run build` inside this directory, which builds
`vendor/freerdp` (if not already present) and then runs `node-gyp rebuild`,
producing `build/Release/nexus_display_host.node`.
`main/services/native-display-host.ts` loads that compiled `.node` file lazily
— every other part of the app (SFTP/FTP/SSH, the terminal, transfers) works
completely normally whether or not this addon has been built; only connecting
to an `rdp` profile touches it.

## Architecture

- `src/addon.mm` — Node-API entry point (`createSession`/`resizeSession`/`destroySession`).
- `src/display_session.h/.mm` — owns the `NexusDisplayNSView` (a layer-backed
  `NSView` that draws whatever BGRA32 frame the backend hands it, and is made
  first responder so it receives real Cocoa mouse/keyboard events directly —
  no synthetic input relay from the renderer) and attaches it into the host
  `BrowserWindow`'s content view at the bounds the renderer reports.
- `src/rdp_backend.h/.mm` — wraps FreeRDP's client C API: connects, runs the
  connect + event loop on its own thread, calls back with decoded framebuffer
  updates + pointer/key event forwarding, and — since we build the `freerdp*`
  instance by hand rather than going through client-common's own
  `freerdp_client_context_new()` — explicitly does two things that function
  would otherwise do for us: registers the static virtual-channel lookup
  table (`freerdp_register_addin_provider`) and sets `instance->LoadChannels`,
  both needed for the "disp" (live resize) channel to load at all.
- `src/display_types.h` — the callback typedefs and `DesktopSize` shared between `display_session.mm` and the backend.

Threading model: each session's FreeRDP instance is created, used and freed
only on its own detached worker thread, which holds a `shared_ptr` to the
backend so it outlives the view. Nothing on the JS/Cocoa main thread ever
`join()`s the worker. `Stop()` sets `stopRequested_` (every condition-variable
wait checks it), calls `freerdp_abort_connect_context` under `instanceMutex_`,
and wakes the event loop. Input, resize and stop reach the worker through
locked state plus a wake-up event; certificate answers go through
`src/trust_gate.h`, where each prompt has an id that only its own answer carries; the view holds a `shared_ptr` input sink
that `Disconnect()` clears synchronously, so late input can't touch freed
memory. Status and certificate callbacks reach JS through
`Napi::ThreadSafeFunction` (`JsBridge` in `addon.mm`), released when the
session is destroyed. Frames never go to JS: the worker keeps the latest frame
and schedules at most one main-queue paint at a time.

## Size, scaling and input

- `renderer/shared/display-resolution.ts` turns the user's choice, the pane's
  bounds and the display's scale factor into a desktop size. The addon gets that
  size with every bounds update and rejects one outside the protocol's limits
  (200 to 8192, even width).
- The size goes into the connection settings, so any server starts at the right
  one. Changes to a running session go through the "disp" channel, and
  `src/resize_controller.h` decides when: once the size has settled for 250 ms,
  one request at a time, and not before the channel is ready.
- Every request is answered through `onDesktop` with the size the server is
  really showing and an outcome: `applied`, `unsupported` (no channel within 5 s
  of connecting, or of losing it), `notApplied` (still another size after 5 s) or `tooLarge`. The
  pane shows a notice for the last three. A channel that comes up later still gets
  the latest size, and a request cut off by a channel closing is sent again on the
  next one.
- **Don't write `FreeRDP_DesktopWidth/Height` before sending a resize.** FreeRDP
  compares them with the size the server comes back with to decide whether to
  call `DesktopResize`; if they already match, the framebuffer keeps its old size.
- `src/view_geometry.h` centres the frame at its own aspect ratio, and drawing
  and pointer mapping share the one rectangle. A frame that fills the pane to
  within two pixels is drawn unscaled.
- `src/input_state.h` tracks held keys. They and any held mouse button are
  released when the view loses the keyboard, is hidden or is moved.

These headers and `src/trust_gate.h` have no Cocoa or FreeRDP in them.
`test/native_logic_test.cpp` tests them, and `npm run test` builds and runs it
(`main/services/native-logic.test.ts`; skipped without a C++ compiler).

**What has been checked for this part:** the backend, the real `NSView` and the
built addon under Electron, against a throwaway loopback server made from
FreeRDP's own server API (start size, resize, a server without the channel, one
that ignores it, scancodes, buttons, wheel, focus, teardown). Not yet checked
against a real Windows or xrdp host, nor by eye on a Retina display.

The certificate prompt ids and the late or replaced channel handling came after
that run. They are covered by the pure tests and the addon builds with them, but
they still need a real host:

- Reconnect while a certificate prompt is open, then answer the new prompt.
- On Windows, change the resolution before signing in: it should apply once the
  "disp" channel opens, even if the pane first said the server can't resize.
- Change the resolution several times during sign-in: the last choice should win.

## Known gaps / real follow-up work

- **⌘ isn't forwarded.** It stays with macOS and Nexus, so there is no Windows
  key and ⌘C doesn't become Ctrl+C. Keys are sent as physical scancodes, so the
  remote session's own keyboard layout decides the character.
- **One monitor, preset sizes.** The view shows a single desktop, so
  multi-monitor isn't offered, and neither are custom sizes.
- **UI scale can't be confirmed.** "Fit to window (Retina)" asks for the
  display's scale factor along with the size, but the protocol has no reply for
  scale. A server that ignores it shows a sharp desktop with a very small UI.
- **Remote pointer shapes aren't drawn**; the Mac arrow is shown throughout.
- **Only the "disp"/"drdynvc" virtual channels are built** (see
  `scripts/build-freerdp.sh`'s explicit per-channel flags) — no clipboard
  redirection, drive/printer redirection, or audio. Every other
  `FreeRDP_Redirect*`/`FreeRDP_Audio*`/`FreeRDP_DeviceRedirection`-family
  setting is explicitly forced off in `NexusPreConnect` (`rdp_backend.mm`);
  leaving any of them on makes `freerdp_client_load_channels` try to load a
  channel this build doesn't have, which fails outright rather than no-oping
  (there's no loadable `.dylib` addin to fall back to — see "Dependency
  licensing"). Re-enabling one means adding it to that build script's channel
  list, ungating the matching setting(s) in `NexusPreConnect`, and (if it
  needs one) adding a real virtual-channel client implementation — the settings
  flag alone doesn't do anything.
- **Rendering is software GDI only** (`FreeRDP_SoftwareGdi`), not the
  GFX/H.264 pipeline — a deliberate tradeoff, since the H.264 path needs
  FFmpeg (see licensing note above). Fine for typical admin/remote-access use;
  noticeably worse than a hardware-accelerated client for video-heavy content
  over a slow link.
- **Auth is password-only.** NLA/TLS credentials work; smart-card and Azure
  AD auth don't — out of scope for now.
- **Server certificates are verified via trust-on-first-use** (`instance->VerifyCertificateEx`,
  see `NexusVerifyCertificateEx`/`RdpBackend::VerifyCertificate` in
  `rdp_backend.mm`), mirroring the SSH host-key verification Nexus already
  does elsewhere (`main/services/known-hosts-store.ts`, now keyed by
  `protocol:host:port` so SSH and RDP fingerprints share one store). The
  connect handshake blocks (on the backend thread) until the renderer answers
  a trust prompt (`display:trustPrompt`/`display:trustDecision`); a changed
  fingerprint surfaces a visibly alarming variant of that prompt rather than
  silently re-trusting. Not yet build-verified against a live server — see
  the top of this file for this addon's current build status.

## Testing once it builds

There's no built-in macOS RDP server, so the easiest local test target is a
throwaway Docker container:

```
docker run -d --name nexus-rdp-test -p 3390:3389 danielguerra/ubuntu-xrdp:latest
docker exec nexus-rdp-test bash -c "echo 'root:<a password>' | chpasswd"
```

Then add an "rdp" connection profile in Nexus pointed at `localhost:3390`
with user `root` and that password. Remove the container (`docker rm -f
nexus-rdp-test`) when done — it's for local testing only, not something to
leave running.
