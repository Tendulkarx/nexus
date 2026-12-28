// Shared types for protocol backends (currently just RdpBackend) driving
// pixels into a DisplaySession's NSView.
#pragma once

#include <cstdint>
#include <functional>
#include <string>

namespace nexus {

// A remote desktop size in pixels, and how large Windows should draw its UI on it (100 = normal, 200 = Retina).
struct DesktopSize {
  int width = 0;
  int height = 0;
  int scalePercent = 100;
  bool operator==(const DesktopSize& other) const {
    return width == other.width && height == other.height && scalePercent == other.scalePercent;
  }
};

// What became of a requested desktop size — see resize_controller.h.
enum class DesktopOutcome {
  Applied,
  Unsupported,  // the server has no Display Control channel, so a running session can't be resized
  NotApplied,   // the server was asked, but is showing a different size
  TooLarge,     // more pixels than the server allows
};

// Called on the backend's own thread with the size the server is showing, and
// the request that report is about.
using DesktopCallback =
    std::function<void(int width, int height, DesktopOutcome outcome, const DesktopSize& requested)>;

// Called on the backend's own thread whenever a region of the remote
// framebuffer changes. `bgra32` points at `width * height * 4` bytes,
// BGRA8888, valid only for the duration of the call.
using FrameCallback = std::function<void(const uint8_t* bgra32, int width, int height)>;

// Called (on the backend thread) on connect success, disconnect, or error.
using DisplayStatusCallback = std::function<void(bool connected, const std::string& errorMessage)>;

// Called (on the backend thread) when the server's TLS certificate needs a
// trust decision — every connection attempt, not just the first, since only
// the JS layer's known-hosts-store knows whether `fingerprint` is new,
// matches what was previously trusted, or has changed. This call itself must
// return quickly (see RdpBackend::VerifyCertificate, which blocks on the answer
// separately) — it's expected to hop off this thread (e.g. dispatch_async)
// and return immediately, not to resolve the trust decision synchronously.
// The answer must carry `promptId` (see trust_gate.h).
using CertificateVerifyCallback = std::function<void(const std::string& fingerprint, uint32_t promptId)>;

}  // namespace nexus
